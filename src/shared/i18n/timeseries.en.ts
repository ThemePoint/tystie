/** InfluxDB and Prometheus: the console's time range bar and time-series widgets in Views. */
const timeseriesEn = {
	language: 'Language',
	languageAuto: 'Language from the text',
	languages: { flux: 'Flux', influxql: 'InfluxQL', sql: 'SQL', promql: 'PromQL', lineProtocol: 'Line protocol (write)' },
	database: 'Bucket or database',
	databaseDefault: 'Connection default',
	range: 'Time range',
	last: 'Last {d}',
	custom: 'Custom range',
	from: 'From',
	to: 'To',
	step: 'Step',
	stepAuto: 'Auto step',
	stepN: 'Step {d}',
	mode: 'Query type',
	rangeQuery: 'Range',
	instantQuery: 'Instant',
	rangeHint: 'The range goes into the query as $timeFilter, $__interval and $__range. Flux reads it as v.timeRangeStart, v.timeRangeStop and v.windowPeriod.',
	promRangeHint: 'Range queries give one value per step, instant queries one value per series at the end of the range. $__rate_interval and $__interval follow the step.',
	writeReadOnly: 'This connection is read-only. Line protocol can not be written.',
	measurement: 'Measurement',
	metric: 'Metric',
	query: 'Query',
};

export default timeseriesEn;
