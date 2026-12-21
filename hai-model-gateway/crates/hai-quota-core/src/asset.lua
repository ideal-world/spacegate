-- 仅单主Redis支持：KEYS1/2沿用原资产key，不能声称跨slot Cluster支持。
local a=cjson.decode(ARGV[1])
local qps,leases,key,control=KEYS[1],KEYS[2],KEYS[3],KEYS[4]
local clock=redis.call('TIME')
local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
if redis.call('HGET',control,'epoch')~=a.epoch or redis.call('HGET',control,'state')~='healthy' then return 'queue_recovery_required' end
if redis.call('HGET',control,'run_id')~=a.run_id then return 'queue_recovery_required' end
if a.op=='renew_batch' then
  if not a.members or #a.members>128 then return 'queue_state_conflict' end
  local confirmed,cancelled,lost={},{},{}
  local mgmt_prefix=ARGV[2]
  local ticket_prefix=ARGV[3]
  for _,m in ipairs(a.members) do
    local mk=mgmt_prefix..m.id
    local tk=ticket_prefix..m.id
    if redis.call('HGET',mk,'cancel_requested')=='1' then
      table.insert(cancelled,m.id)
    else
      local towner=redis.call('HGET',tk,'owner')
      local tstate=redis.call('HGET',tk,'state')
      if towner==m.owner and tstate=='granted' then
        local ok=true
        if m.concurrent>=0 then
          local expires=tonumber(redis.call('ZSCORE',m.lease_key,m.id) or '0')
          if expires<=now then
            redis.call('ZREM',m.lease_key,m.id)
            redis.call('HSET',tk,'state','terminal')
            ok=false
          else
            redis.call('ZADD',m.lease_key,now+m.ttl,m.id)
            redis.call('PEXPIRE',m.lease_key,m.ttl*2)
          end
        end
        if ok then
          local original=tonumber(redis.call('HGET',tk,'deadline') or '0')
          redis.call('PEXPIREAT',tk,math.max(now+600000,now+2*m.ttl,original+12000))
          table.insert(confirmed,m.id)
        else
          table.insert(lost,m.id)
        end
      else
        table.insert(lost,m.id)
      end
    end
  end
  return cjson.encode({confirmed=confirmed,cancelled=cancelled,lost=lost})
end
local owner=redis.call('HGET',key,'owner')
local state=redis.call('HGET',key,'state')
local function retain()
  local original=tonumber(redis.call('HGET',key,'deadline') or '0')
  local deadline=math.max(original,a.deadline or 0)
  redis.call('HSET',key,'deadline',deadline)
  redis.call('PEXPIREAT',key,math.max(now+600000,now+2*a.ttl,deadline+12000))
end
if owner and owner~=a.owner then return 'queue_state_conflict' end
if a.op=='cancel' then
  redis.call('ZREM',leases,a.id)
  redis.call('HSET',key,'owner',a.owner,'state','terminal');retain()
  return 'ok'
end
if redis.call('HGET',KEYS[5],'cancel_requested')=='1' then return 'request_cancelled' end
if state=='terminal' then return 'queue_state_conflict' end
if a.op=='renew' then
  if state~='granted' then return 'queue_state_conflict' end
  if a.concurrent>=0 then
    local expires=tonumber(redis.call('ZSCORE',leases,a.id) or '0')
    if expires<=now then
      redis.call('ZREM',leases,a.id);redis.call('HSET',key,'state','terminal');retain();return 'queue_state_conflict'
    end
    redis.call('ZADD',leases,now+a.ttl,a.id);redis.call('PEXPIRE',leases,a.ttl*2)
  end
  retain();return 'ok'
end
if a.op~='acquire' or state then return 'queue_state_conflict' end
if a.deadline<=now then return 'queue_wait_timeout' end
if a.deadline>now+86400000 or a.deadline>9007199254740991 then return 'queue_state_conflict' end
-- 结果只执行一次；拒绝也留下终态，调用方不会排回资源队列。
redis.call('HSET',key,'owner',a.owner,'state','terminal');retain()
if a.concurrent>=0 then
  redis.call('ZREMRANGEBYSCORE',leases,'-inf',now)
  if redis.call('ZCARD',leases)>=a.concurrent then return 'concurrent_rejected' end
end
if a.qps>=0 then
  local window=qps..':'..tostring(math.floor(now/1000))
  local count=redis.call('INCR',window)
  if count==1 then redis.call('PEXPIRE',window,2000) end
  if count>a.qps then return 'rate_limited' end
end
if a.concurrent>=0 then redis.call('ZADD',leases,now+a.ttl,a.id);redis.call('PEXPIRE',leases,a.ttl*2) end
redis.call('HSET',key,'state','granted')
return 'granted'
