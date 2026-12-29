/** InfluxDB und Prometheus: Zeitraum-Leiste der Konsole und Zeitreihen-Widgets in Ansichten. */
const timeseriesDe = {
	language: 'Sprache',
	languageAuto: 'Sprache aus dem Text',
	languages: { flux: 'Flux', influxql: 'InfluxQL', sql: 'SQL', promql: 'PromQL', lineProtocol: 'Line Protocol (schreiben)' },
	database: 'Bucket oder Datenbank',
	databaseDefault: 'Standard der Verbindung',
	range: 'Zeitraum',
	last: 'Letzte {d}',
	custom: 'Eigener Zeitraum',
	from: 'Von',
	to: 'Bis',
	step: 'Schrittweite',
	stepAuto: 'Schritt automatisch',
	stepN: 'Schritt {d}',
	mode: 'Abfrageart',
	rangeQuery: 'Bereich',
	instantQuery: 'Zeitpunkt',
	rangeHint: 'Der Zeitraum geht als $timeFilter, $__interval und $__range in die Abfrage ein. Flux liest ihn als v.timeRangeStart, v.timeRangeStop und v.windowPeriod.',
	promRangeHint: 'Bereichsabfragen liefern einen Wert pro Schritt, Zeitpunktabfragen einen Wert pro Serie am Ende des Zeitraums. $__rate_interval und $__interval folgen der Schrittweite.',
	writeReadOnly: 'Diese Verbindung ist schreibgeschützt. Line Protocol kann nicht geschrieben werden.',
	measurement: 'Measurement',
	metric: 'Metrik',
	query: 'Abfrage',
};

export default timeseriesDe;
