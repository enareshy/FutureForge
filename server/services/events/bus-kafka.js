// Kafka adapter for the event bus (also used for Redpanda). It plugs into `registerBusProvider`, so nothing else changes when a customer moves
// from the built-in database bus to a broker:
//
//   publish(envelope)        sends the envelope to its topic (`envelope.topic_code`, default `domain-events`)
//   enqueue(queue, message)  sends a message to the topic named for the queue
//   drain(queue, limit)      takes up to `limit` waiting messages for this application's consumer group and commits them (used by the MES intake)
//   health()                 asks the cluster for its topics
//
//   KAFKA_BROKERS=host1:9092,host2:9092     KAFKA_CLIENT_ID=futureforge
//   KAFKA_SSL=true                          KAFKA_SASL_USERNAME / KAFKA_SASL_PASSWORD / KAFKA_SASL_MECHANISM (plain, scram-sha-256, scram-sha-512)
//
// Delivery is at least once: a message is committed only after drain returns it, and MES intake stores an event once per (source, event id), so a
// redelivery is harmless.
import { Kafka, logLevel } from "kafkajs";
import { registerBusProvider } from "./bus.js";

const adapters = new Map();

function brokersOf(config) {
  const raw = config.brokers ?? process.env.KAFKA_BROKERS ?? "";
  const list = Array.isArray(raw) ? raw : String(raw).split(",");
  const brokers = list.map((b) => String(b).trim()).filter(Boolean);
  if (!brokers.length) throw new Error("The kafka bus adapter needs KAFKA_BROKERS (or config.brokers)");
  return brokers;
}

export function createKafkaBus({ config = {} } = {}) {
  const brokers = brokersOf(config);
  const clientId = config.clientId || process.env.KAFKA_CLIENT_ID || "futureforge";
  const groupPrefix = config.groupPrefix || clientId;
  const username = config.saslUsername ?? process.env.KAFKA_SASL_USERNAME;
  const kafka = new Kafka({
    clientId,
    brokers,
    logLevel: logLevel.ERROR,
    ssl: config.ssl ?? process.env.KAFKA_SSL === "true",
    ...(username ? { sasl: { mechanism: config.saslMechanism || process.env.KAFKA_SASL_MECHANISM || "plain", username, password: config.saslPassword ?? process.env.KAFKA_SASL_PASSWORD } } : {}),
    retry: { retries: 3, initialRetryTime: 200 },
  });
  let producer = null;
  const send = async (topic, key, value) => {
    if (!producer) {
      producer = kafka.producer({ allowAutoTopicCreation: true });
      await producer.connect();
    }
    return producer.send({ topic, messages: [{ key: key == null ? null : String(key), value: JSON.stringify(value) }] });
  };

  return {
    code: "kafka",
    durable: true,
    async publish(envelope) {
      const topic = envelope.topic_code || "domain-events";
      await send(topic, envelope.aggregate_id ?? envelope.event_id ?? null, envelope);
      return { published: true, topic_code: topic };
    },
    async enqueue(queueCode, message) {
      await send(queueCode, message?.key ?? message?.event_id ?? null, message);
      return { enqueued: true, queue_code: queueCode };
    },
    async drain(queueCode, limit = 100, { waitMs = 8000, idleMs = 1500 } = {}) {
      const consumer = kafka.consumer({ groupId: `${groupPrefix}-${queueCode}`, allowAutoTopicCreation: true });
      const taken = [];
      const offsets = new Map();
      await consumer.connect();
      try {
        await consumer.subscribe({ topic: queueCode, fromBeginning: true });
        await new Promise((resolve, reject) => {
          let idle = null;
          const started = Date.now();
          const finish = () => {
            clearTimeout(idle);
            clearTimeout(cap);
            resolve();
          };
          const arm = () => {
            clearTimeout(idle);
            idle = setTimeout(finish, taken.length ? idleMs : Math.max(idleMs, waitMs - (Date.now() - started)));
          };
          const cap = setTimeout(finish, waitMs);
          consumer
            .run({
              autoCommit: false,
              eachMessage: async ({ partition, message }) => {
                if (taken.length >= limit) return;
                try {
                  taken.push(JSON.parse(message.value.toString()));
                } catch {
                  taken.push({ raw: message.value.toString() }); // not JSON: handed on as it came; intake will reject it with a reason
                }
                offsets.set(partition, (BigInt(message.offset) + 1n).toString());
                if (taken.length >= limit) finish();
                else arm();
              },
            })
            .catch(reject);
          arm();
        });
        // Commit what was taken while the consumer still belongs to its group, then leave it.
        if (offsets.size) await consumer.commitOffsets([...offsets].map(([partition, offset]) => ({ topic: queueCode, partition, offset })));
        await consumer.stop();
      } finally {
        await consumer.disconnect().catch(() => {});
      }
      return taken;
    },
    async health() {
      const admin = kafka.admin();
      try {
        await admin.connect();
        const topics = await admin.listTopics();
        return { provider: "kafka", connected: true, brokers, topics: topics.length };
      } catch (error) {
        return { provider: "kafka", connected: false, brokers, error: error.message };
      } finally {
        await admin.disconnect().catch(() => {});
      }
    },
    async close() {
      if (producer) await producer.disconnect().catch(() => {});
      producer = null;
    },
  };
}

/** Make `provider: "kafka"` resolvable. Idempotent. One adapter (and producer connection) per broker list. */
export function registerKafkaBus() {
  registerBusProvider("kafka", ({ config }) => {
    const key = JSON.stringify([config?.brokers ?? process.env.KAFKA_BROKERS ?? "", config?.clientId ?? process.env.KAFKA_CLIENT_ID ?? ""]);
    if (!adapters.has(key)) adapters.set(key, createKafkaBus({ config: config || {} }));
    return adapters.get(key);
  });
}

export async function closeKafkaBuses() {
  for (const adapter of adapters.values()) await adapter.close();
  adapters.clear();
}
