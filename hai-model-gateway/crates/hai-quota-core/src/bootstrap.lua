-- 仅在同一主库确认 namespace 为空后创建控制记录。
local control=KEYS[1]
local proposed,observed,prefix,adopt_existing=ARGV[1],ARGV[2],ARGV[3],ARGV[4]=='1'
local kind=redis.call('TYPE',control).ok
if kind~='none' and kind~='hash' then return 'recovery_required' end
local info=redis.call('INFO','all')
local function field(name) return string.match('\n'..info,'\n'..name..':([^\r\n]+)') end
if field('run_id')~=observed or field('role')~='master' or field('loading')~='0' or field('maxmemory_policy')~='noeviction' then return 'recovery_required' end
if kind=='hash' then
  local epoch=redis.call('HGET',control,'epoch')
  if epoch and redis.call('HGET',control,'run_id')==observed and redis.call('HGET',control,'state')=='healthy' and (adopt_existing or epoch==proposed) then
    return epoch
  end
  return 'recovery_required'
end
if redis.call('EXISTS',unpack(KEYS))>0 then return 'recovery_required' end
-- 索引也可能丢失；必须完成扫描才能确认没有孤立的票据或账本。
local cursor='0'
for _=1,64 do
  local batch=redis.call('SCAN',cursor,'MATCH',prefix..':*','COUNT',1000)
  cursor=batch[1]
  if #batch[2]>0 then return 'recovery_required' end
  if cursor=='0' then
    redis.call('HSET',control,'epoch',proposed,'state','healthy','run_id',observed)
    return proposed
  end
end
return 'scan_limit'
