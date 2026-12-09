use super::*;
use std::time::Duration;

#[tokio::test]
async fn channel_registry_retains_notifications_and_cleans_concurrent_last_exits() {
    let delivery = Delivery::default();
    let key = (Uuid::new_v4(), Uuid::new_v4());
    for _ in 0..64 {
        let mut queue = delivery.queue(key.0, (Uuid::new_v4(), 0), 1);
        queue.subscribe(key.1);
        let mut notification = delivery.notification(key.0, key.1, 1);
        notification.complete();
        let fanout = notification.channel.fanout.clone();
        drop(queue);
        assert_eq!(delivery.recipients.lock().unwrap().len(), 1);
        let mut replacement = delivery.queue(key.0, (Uuid::new_v4(), 0), 1);
        replacement.subscribe(key.1);
        assert!(Arc::ptr_eq(&replacement.channels[&key.1].fanout, &fanout));
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                barrier.wait();
                drop(replacement);
            });
            scope.spawn(|| {
                barrier.wait();
                drop(notification);
            });
        });
        assert!(delivery.recipients.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn holding_one_channels_recipients_does_not_lock_the_registry_or_another_channel() {
    let delivery = Delivery::default();
    let org = Uuid::new_v4();
    let channel = Uuid::new_v4();
    let mut queue = delivery.queue(org, (Uuid::new_v4(), 0), 1);
    queue.subscribe(channel);
    let fanout = queue.channels[&channel].fanout.clone();
    let locked = fanout.recipients.lock().unwrap();
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let mut notification = delivery.notification(org, channel, 1);
            notification.complete();
            let mut other = delivery.queue(org, (Uuid::new_v4(), 0), 1);
            other.subscribe(Uuid::new_v4());
            drop(other);
            drop(notification);
            sender.send(()).unwrap();
        });
        let result = receiver.recv_timeout(Duration::from_secs(2));
        drop(locked);
        result.unwrap();
    });
}
