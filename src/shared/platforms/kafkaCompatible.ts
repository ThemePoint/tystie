import { kafka } from './kafka';
import type { ServerPlatform } from './types';

/**
 * Kafka's protocol from other servers and clouds: the Kafka driver and dashboard, plus what the
 * product offers next to it on the overview (main/drivers/kafkaCompatible).
 */

/**
 * Redpanda: Kafka API (9092), plus its Admin API (9644: cluster health, brokers, partition balancer)
 * and Schema Registry (8081). Both are found next to the first broker unless given; a SASL login is
 * also used for them (Redpanda's HTTP basic auth takes the same users).
 */
export const redpanda = {
	id: 'redpanda',
	dialect: 'kafka',
	variantOf: 'kafka',
	label: 'Redpanda',
	icon: { hex: '#E2401B' },
	kind: 'server',
	defaultPort: 9092,
	authMethods: ['none', 'password'],
	cloudProviders: [],
	url: { schemes: ['redpanda'], style: 'uri', hosts: ['.redpanda.com'] },
	form: {
		...kafka.form,
		extraFields: [
			...kafka.form.extraFields,
			{ param: 'adminApi', label: 'adminApi', placeholder: 'http://localhost:9644' },
			{ param: 'schemaRegistry', label: 'schemaRegistry', placeholder: 'http://localhost:8081' },
		],
	},
} as const satisfies ServerPlatform;

/**
 * Azure Event Hubs through its Kafka endpoint (namespace:9093, TLS): SASL PLAIN with the user
 * `$ConnectionString` and the namespace's connection string as password. Event hubs are the topics.
 */
export const eventhubs = {
	id: 'eventhubs',
	dialect: 'kafka',
	variantOf: 'kafka',
	label: 'Azure Event Hubs',
	icon: { hex: '#0078D4' },
	kind: 'server',
	defaultPort: 9093,
	authMethods: ['password'],
	cloudProviders: [],
	url: { schemes: ['eventhubs'], style: 'uri', hosts: ['.servicebus.windows.net'] },
	form: {
		labels: { host: 'namespace', password: 'connectionString' },
		authLabels: { password: 'connectionString' },
		hostPlaceholder: 'my-namespace.servicebus.windows.net',
		hideUser: true,
		hideDatabase: true,
	},
} as const satisfies ServerPlatform;

/**
 * Confluent Cloud: the bootstrap server, an API key and secret (SASL PLAIN over TLS). Optionally its
 * Schema Registry with a key and secret of its own (the secret is kept in the vault).
 */
export const confluent = {
	id: 'confluent',
	dialect: 'kafka',
	variantOf: 'kafka',
	label: 'Confluent Cloud',
	icon: { hex: '#1E3A8A' },
	kind: 'server',
	defaultPort: 9092,
	authMethods: ['password'],
	cloudProviders: [],
	url: { schemes: ['confluent'], style: 'uri', hosts: ['.confluent.cloud'] },
	form: {
		labels: { host: 'bootstrapServer', user: 'apiKey', password: 'apiSecret' },
		hostPlaceholder: 'pkc-xxxxx.eu-central-1.aws.confluent.cloud',
		hideDatabase: true,
		authLabels: { password: 'apiKeySecret' },
		extraFields: [
			{ param: 'schemaRegistry', label: 'schemaRegistry', placeholder: 'https://psrc-xxxxx.eu-central-1.aws.confluent.cloud' },
			{ param: 'schemaRegistryKey', label: 'schemaRegistryKey' },
			{ param: 'schemaRegistrySecret', label: 'schemaRegistrySecret', secret: true },
		],
	},
} as const satisfies ServerPlatform;
