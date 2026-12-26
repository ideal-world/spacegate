use super::{Redis, RedisConfEvent, CONF_EVENT_CHANNEL};
use crate::{
    service::{config_format::ConfigFormat, ConfigEventType, ConfigType, CreateListener, Listen, ListenEvent, ListenerHealth, Retrieve as _},
    Config,
};
use futures_util::StreamExt;
use std::{task::ready, time::Duration};
use tracing::error;

pub struct RedisListener {
    rx: tokio::sync::mpsc::UnboundedReceiver<(ConfigType, ConfigEventType)>,
    health: ListenerHealth,
}

impl<F> CreateListener for Redis<F>
where
    F: ConfigFormat + Clone + Send + Sync + 'static,
{
    const CONFIG_LISTENER_NAME: &'static str = "redis";
    type Listener = RedisListener;
    async fn create_listener(&self) -> Result<(Config, Self::Listener), Box<dyn std::error::Error + Sync + Send + 'static>> {
        let client = redis::Client::open(self.param.clone())?;
        let mut pubsub = client.get_async_pubsub().await?;
        pubsub.subscribe(CONF_EVENT_CHANNEL).await?;
        let config = self.retrieve_config().await?;
        let (evt_tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let health = ListenerHealth::default();
        health.update(|state| state.connected = true);
        let task_health = health.clone();
        tokio::spawn(async move {
            loop {
                {
                    let mut stream = pubsub.on_message();
                    loop {
                        let message = tokio::select! {
                            _ = evt_tx.closed() => return,
                            message = stream.next() => message,
                        };
                        let Some(message) = message else {
                            break;
                        };
                        match message.get_payload::<RedisConfEvent>() {
                            Ok(event) => {
                                if evt_tx.send((event.0, event.1)).is_err() {
                                    return;
                                }
                            }
                            Err(error) => {
                                error!(%error, "Failed to decode Redis config event; scheduling full resync");
                                task_health.update(|state| {
                                    state.last_error = Some("Invalid Redis config event".into());
                                    state.resync_pending = true;
                                });
                                if evt_tx.send((ConfigType::Global, ConfigEventType::Update)).is_err() {
                                    return;
                                }
                            }
                        }
                    }
                }
                task_health.update(|state| {
                    state.connected = false;
                    state.resync_pending = true;
                    state.last_error = Some("Redis config subscription disconnected".into());
                });
                let mut attempt = 0usize;
                loop {
                    let delay = [200, 500, 1000, 2000, 5000][attempt.min(4)];
                    tokio::select! {
                        _ = evt_tx.closed() => return,
                        _ = tokio::time::sleep(Duration::from_millis(delay)) => {}
                    }
                    task_health.update(|state| state.reconnect_count += 1);
                    let connection = tokio::select! {
                        _ = evt_tx.closed() => return,
                        result = tokio::time::timeout(Duration::from_secs(5), async {
                            let mut connection = client.get_async_pubsub().await?;
                            connection.subscribe(CONF_EVENT_CHANNEL).await?;
                            redis::RedisResult::Ok(connection)
                        }) => result,
                    };
                    match connection {
                        Ok(Ok(connection)) => {
                            pubsub = connection;
                            task_health.update(|state| {
                                state.connected = true;
                                state.last_error = None;
                            });
                            if evt_tx.send((ConfigType::Global, ConfigEventType::Update)).is_err() {
                                return;
                            }
                            break;
                        }
                        _ => {
                            error!("Failed to reconnect Redis config subscription; retrying");
                            task_health.update(|state| state.last_error = Some("Redis config reconnect failed or timed out".into()));
                            attempt = attempt.saturating_add(1);
                        }
                    }
                }
            }
        });

        Ok((config, RedisListener { rx, health }))
    }
}

impl Listen for RedisListener {
    fn poll_next(&mut self, cx: &mut std::task::Context<'_>) -> std::task::Poll<Result<ListenEvent, crate::BoxError>> {
        if let Some(next) = ready!(self.rx.poll_recv(cx)) {
            std::task::Poll::Ready(Ok(next.into()))
        } else {
            std::task::Poll::Ready(Err("Redis config listener closed".into()))
        }
    }
    fn health(&self) -> Option<ListenerHealth> {
        Some(self.health.clone())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use tokio::{
        io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
        net::TcpListener,
        sync::Notify,
        time::{timeout, Duration},
    };

    pub(crate) async fn command(reader: &mut BufReader<tokio::net::TcpStream>) -> Option<Vec<String>> {
        let mut line = String::new();
        reader.read_line(&mut line).await.ok()?;
        let count: usize = line.trim().strip_prefix('*')?.parse().ok()?;
        let mut parts = Vec::new();
        for _ in 0..count {
            line.clear();
            reader.read_line(&mut line).await.ok()?;
            let len: usize = line.trim().strip_prefix('$')?.parse().ok()?;
            let mut bytes = vec![0; len + 2];
            reader.read_exact(&mut bytes).await.ok()?;
            parts.push(String::from_utf8(bytes[..len].to_vec()).ok()?);
        }
        Some(parts)
    }

    #[tokio::test]
    async fn subscribes_before_snapshot_and_reconnects_with_resync_and_health() {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("redis://{}/", server.local_addr().unwrap());
        let subscriptions = Arc::new(AtomicUsize::new(0));
        let drop_connection = Arc::new(Notify::new());
        let task = tokio::spawn({
            let subscriptions = subscriptions.clone();
            let drop_connection = drop_connection.clone();
            async move {
                while let Ok((socket, _)) = server.accept().await {
                    let subscriptions = subscriptions.clone();
                    let drop_connection = drop_connection.clone();
                    tokio::spawn(async move {
                        let mut reader = BufReader::new(socket);
                        while let Some(parts) = command(&mut reader).await {
                            match parts[0].to_uppercase().as_str() {
                                "SUBSCRIBE" => {
                                    let count = subscriptions.fetch_add(1, Ordering::SeqCst);
                                    reader.get_mut().write_all(b"*3\r\n$9\r\nsubscribe\r\n$13\r\nsg:conf:event\r\n:1\r\n").await.unwrap();
                                    reader.get_mut().write_all(b"*3\r\n$7\r\nmessage\r\n$13\r\nsg:conf:event\r\n$30\r\nupdate/httproute/edge/buffered\r\n").await.unwrap();
                                    if count == 0 {
                                        drop_connection.notified().await;
                                    } else {
                                        std::future::pending::<()>().await;
                                    }
                                    return;
                                }
                                "HGETALL" => {
                                    assert!(subscriptions.load(Ordering::SeqCst) > 0, "snapshot preceded subscription");
                                    reader.get_mut().write_all(b"*0\r\n").await.unwrap();
                                }
                                "PING" => reader.get_mut().write_all(b"+PONG\r\n").await.unwrap(),
                                _ => reader.get_mut().write_all(b"+OK\r\n").await.unwrap(),
                            }
                        }
                    });
                }
            }
        });
        let backend = Redis::new(url, crate::service::config_format::Json::default()).unwrap();
        let (_, mut listener) = timeout(Duration::from_secs(3), backend.create_listener()).await.unwrap().unwrap();
        assert_eq!(<Redis<crate::service::config_format::Json> as CreateListener>::CONFIG_LISTENER_NAME, "redis");
        let event = timeout(Duration::from_secs(3), futures_util::future::poll_fn(|cx| listener.poll_next(cx))).await.unwrap().unwrap();
        assert!(matches!(event.config, ConfigType::Route { .. }));
        assert!(listener.health().unwrap().snapshot().connected);
        let started = std::time::Instant::now();
        drop_connection.notify_one();
        timeout(Duration::from_secs(2), async {
            while listener.health().unwrap().snapshot().connected {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let disconnected = listener.health().unwrap().snapshot();
        assert!(disconnected.last_error.is_some());
        let event = timeout(Duration::from_secs(3), futures_util::future::poll_fn(|cx| listener.poll_next(cx))).await.unwrap().unwrap();
        assert!(matches!(event.config, ConfigType::Global));
        assert!(started.elapsed() >= Duration::from_millis(150));
        let health = listener.health().unwrap().snapshot();
        assert!(health.connected && health.last_error.is_none());
        assert_eq!(health.reconnect_count, 1);
        let event = timeout(Duration::from_secs(3), futures_util::future::poll_fn(|cx| listener.poll_next(cx))).await.unwrap().unwrap();
        assert!(matches!(event.config, ConfigType::Route { .. }));
        drop(listener);
        task.abort();
    }
}
