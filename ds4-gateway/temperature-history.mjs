// Bounded, read-only temperature history for the hardware machines. One point
// per machine per minute, keeping the hottest reading from each sensor in that
// minute. This is a display aid, not a hardware control path.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const BUCKET_MS = 60000;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_POINTS = Math.ceil(RETENTION_MS / BUCKET_MS);
const MAX_BYTES = 8 * 1024 * 1024;
const STALE_MS = 5 * 60 * 1000;
const ID = /^[a-zA-Z0-9][\w-]{0,63}$/;
const SENSOR = /^[a-zA-Z0-9_]{1,32}$/;
const SCOPES = new Set(['gpu', 'cpu', 'ambient', 'board']);

const finite = (value, min, max) => {
  if (value === null || value === undefined || typeof value === 'string' && !value.trim()) return null;
  const number = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isFinite(number) && number >= min && number <= max ? number : null;
};
const integer = (value, min, max) => {
  const number = finite(value, min, max);
  return number !== null && Number.isInteger(number) ? number : null;
};

function cleanPoint(raw, now, bucketMs = BUCKET_MS) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const time = finite(raw.time, 1, Number.MAX_SAFE_INTEGER);
  if (time === null || time > now + 5000 || time < now - RETENTION_MS) return null;
  const temperatures = [];
  for (const row of Array.isArray(raw.temperatures) ? raw.temperatures.slice(0, 8) : []) {
    if (!row || typeof row !== 'object' || typeof row.sensor !== 'string' || !SENSOR.test(row.sensor) || !SCOPES.has(row.scope)) continue;
    const celsius = finite(row.celsius, -50, 150);
    if (celsius === null) continue;
    const critical = finite(row.critical_celsius, -50, 200);
    temperatures.push({
      sensor: row.sensor,
      scope: row.scope,
      celsius,
      ...(critical !== null && critical > celsius ? {critical_celsius: critical} : {}),
    });
  }
  const point = {time: Math.floor(time / bucketMs) * bucketMs, samples: 1};
  if (temperatures.length) point.temperatures = temperatures;
  if (typeof raw.thermal_throttling === 'boolean') point.thermal_throttling = raw.thermal_throttling;
  const thermalState = integer(raw.thermal_state, 0, 3);
  if (thermalState !== null) point.thermal_state = thermalState;
  return point.temperatures || point.thermal_throttling !== undefined || point.thermal_state !== undefined ? point : null;
}

function mergePoint(previous, next) {
  const sensors = new Map();
  for (const point of [previous, next]) {
    for (const row of point?.temperatures ?? []) {
      const old = sensors.get(row.sensor);
      if (!old) {
        sensors.set(row.sensor, {...row});
        continue;
      }
      const critical = [old.critical_celsius, row.critical_celsius].filter(Number.isFinite).sort((a, b) => b - a)[0];
      sensors.set(row.sensor, {
        sensor: row.sensor,
        scope: row.scope,
        celsius: Math.max(old.celsius, row.celsius),
        ...(critical !== undefined ? {critical_celsius: critical} : {}),
      });
    }
  }
  const point = {time: previous.time, samples: (previous.samples ?? 1) + (next.samples ?? 1)};
  if (sensors.size) point.temperatures = [...sensors.values()].sort((a, b) => a.sensor.localeCompare(b.sensor));
  if (previous.thermal_throttling === true || next.thermal_throttling === true) point.thermal_throttling = true;
  else if (previous.thermal_throttling === false || next.thermal_throttling === false) point.thermal_throttling = false;
  const states = [previous.thermal_state, next.thermal_state].filter(Number.isInteger);
  if (states.length) point.thermal_state = Math.max(...states);
  return point;
}

function cleanPoints(raw, now, bucketMs = BUCKET_MS) {
  const points = [];
  for (const row of Array.isArray(raw) ? raw.slice(-MAX_POINTS) : []) {
    const point = cleanPoint(row, now, bucketMs);
    if (!point) continue;
    const previous = points.at(-1);
    if (previous?.time === point.time) points[points.length - 1] = mergePoint(previous, point);
    else if (!previous || point.time > previous.time) points.push(point);
  }
  return points.filter(point => point.time >= now - RETENTION_MS);
}

export class TemperatureHistory {
  constructor(filename, {now = Date.now, bucketMs = BUCKET_MS, retentionMs = RETENTION_MS, maxBytes = MAX_BYTES} = {}) {
    Object.assign(this, {filename, now, bucketMs, retentionMs, maxBytes});
    this.nodes = new Map();
    this.status = 'waiting';
    this.savedAt = null;
    this.dirty = false;
    try {
      const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid temperature history file');
        const raw = JSON.parse(fs.readFileSync(fd, 'utf8'));
        if (raw?.schema !== 1 || !raw.nodes || typeof raw.nodes !== 'object' || Array.isArray(raw.nodes)) throw new Error('Unsupported temperature history');
        const at = now();
        for (const [id, entry] of Object.entries(raw.nodes)) {
          if (!ID.test(id) || !entry || typeof entry !== 'object') continue;
          const points = cleanPoints(entry.points, at, this.bucketMs);
          if (!points.length) continue;
          const lastSampleAt = finite(entry.last_sample_at, 1, Number.MAX_SAFE_INTEGER) ?? points.at(-1).time;
          this.nodes.set(id, {points, last_sample_at: lastSampleAt});
        }
        this.savedAt = finite(raw.saved_at, 1, Number.MAX_SAFE_INTEGER);
        this.status = 'loaded';
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      this.status = error.code === 'ENOENT' ? 'new' : 'unavailable';
    }
  }

  observe(raw) {
    const id = raw?.node;
    if (typeof id !== 'string' || !ID.test(id)) return false;
    const at = this.now();
    const point = cleanPoint(raw, at, this.bucketMs);
    if (!point) return false;
    const node = this.nodes.get(id) ?? {points: [], last_sample_at: null};
    const previous = node.points.at(-1);
    if (previous?.time === point.time) node.points[node.points.length - 1] = mergePoint(previous, point);
    else if (!previous || point.time > previous.time) node.points.push(point);
    else return false;
    node.points = node.points.filter(row => row.time >= at - this.retentionMs).slice(-MAX_POINTS);
    node.last_sample_at = Math.max(node.last_sample_at ?? 0, finite(raw.time, 1, Number.MAX_SAFE_INTEGER) ?? point.time);
    this.nodes.set(id, node);
    this.dirty = true;
    return true;
  }

  snapshot(id, {hours = 24, now = this.now()} = {}) {
    if (typeof id !== 'string' || !ID.test(id)) return {schema: 1, node: null, status: 'unknown', points: []};
    const span = Math.max(1, Math.min(24, Number.isFinite(Number(hours)) ? Number(hours) : 24));
    const from = now - span * 60 * 60 * 1000;
    const node = this.nodes.get(id);
    if (!node) return {schema: 1, node: id, status: 'empty', hours: span, bucket_ms: this.bucketMs, retention_ms: this.retentionMs, last_sample_at: null, points: [], sensors: []};
    const points = node.points.filter(point => point.time >= from && point.time <= now + 5000);
    const sensors = new Map();
    for (const point of points) {
      for (const row of point.temperatures ?? []) {
        const value = sensors.get(row.sensor) ?? {sensor: row.sensor, scope: row.scope, critical_celsius: null, last_celsius: null, min_celsius: null, max_celsius: null, points: 0};
        value.critical_celsius = [value.critical_celsius, row.critical_celsius].filter(Number.isFinite).sort((a, b) => b - a)[0] ?? null;
        value.last_celsius = row.celsius;
        value.min_celsius = value.min_celsius === null ? row.celsius : Math.min(value.min_celsius, row.celsius);
        value.max_celsius = value.max_celsius === null ? row.celsius : Math.max(value.max_celsius, row.celsius);
        value.points++;
        sensors.set(row.sensor, value);
      }
    }
    const last = node.last_sample_at;
    const status = !points.length ? 'empty' : now - last > STALE_MS ? 'stale' : 'ready';
    return {
      schema: 1,
      node: id,
      status,
      hours: span,
      bucket_ms: this.bucketMs,
      retention_ms: this.retentionMs,
      last_sample_at: last,
      points,
      sensors: [...sensors.values()].sort((a, b) => a.sensor.localeCompare(b.sensor)),
    };
  }

  /**
   * Compact multi-node series for the Rings page. One value per scope per
   * bucket: the hottest sensor in that scope. The response contains only node
   * ids, timestamps, scopes and temperatures, never sensor names or raw data.
   */
  trends(ids, {hours = 24, bucketMs = 15 * 60 * 1000, now = this.now()} = {}) {
    const span = Math.max(1, Math.min(24, Number.isFinite(Number(hours)) ? Number(hours) : 24));
    const bucket = Math.max(60000, Math.min(60 * 60 * 1000, Number.isFinite(Number(bucketMs)) ? Number(bucketMs) : 15 * 60 * 1000));
    const from = now - span * 60 * 60 * 1000;
    const nodes = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      if (typeof id !== 'string' || !ID.test(id)) continue;
      const snapshot = this.snapshot(id, {hours: span, now});
      const byScope = new Map();
      for (const point of snapshot.points) {
        const at = Math.floor(point.time / bucket) * bucket;
        for (const row of point.temperatures ?? []) {
          if (!SCOPES.has(row.scope) || !Number.isFinite(row.celsius)) continue;
          const scope = byScope.get(row.scope) ?? {scope: row.scope, buckets: new Map(), critical_celsius: null};
          if (Number.isFinite(row.critical_celsius)) scope.critical_celsius = Math.max(scope.critical_celsius ?? -Infinity, row.critical_celsius);
          const old = scope.buckets.get(at);
          if (old === undefined || row.celsius > old) scope.buckets.set(at, row.celsius);
          byScope.set(row.scope, scope);
        }
      }
      const scopes = [...byScope.values()].map(scope => {
        const points = [...scope.buckets.entries()].sort((a, b) => a[0] - b[0]);
        const values = points.map(row => row[1]);
        const sensors = snapshot.sensors.filter(row => row.scope === scope.scope && Number.isFinite(row.last_celsius));
        const latest = sensors.reduce((best, row) => !best || row.last_celsius > best.last_celsius ? row : best, null);
        return {
          scope: scope.scope,
          latest: latest?.last_celsius ?? values.at(-1) ?? null,
          min_celsius: values.length ? Math.min(...values) : null,
          max_celsius: values.length ? Math.max(...values) : null,
          critical_celsius: Number.isFinite(scope.critical_celsius) ? scope.critical_celsius : null,
          points: points.map(([time, celsius]) => [time, celsius]),
        };
      }).sort((a, b) => a.scope.localeCompare(b.scope));
      nodes.push({id, status: snapshot.status, last_sample_at: snapshot.last_sample_at, scopes});
    }
    return {schema: 1, hours: span, bucket_ms: bucket, generated_at: now, nodes};
  }

  meta() {
    return {schema: 1, status: this.status, saved_at: this.savedAt, bucket_ms: this.bucketMs, retention_ms: this.retentionMs, nodes: this.nodes.size};
  }

  save() {
    if (!this.dirty) return this.status;
    let temporary;
    try {
      try {
        if (!fs.lstatSync(this.filename).isFile()) throw new Error('Not a regular file');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const at = this.now();
      const nodes = {};
      for (const [id, node] of this.nodes) {
        const points = node.points.filter(point => point.time >= at - this.retentionMs).slice(-MAX_POINTS);
        if (!ID.test(id) || !points.length) continue;
        nodes[id] = {last_sample_at: node.last_sample_at, points};
      }
      let bytes = JSON.stringify({schema: 1, saved_at: at, nodes});
      // Keep the file bounded even if a future configuration adds many machines.
      for (let attempt = 0; attempt < 8 && Buffer.byteLength(bytes) > this.maxBytes; attempt++) {
        for (const entry of Object.values(nodes)) entry.points = entry.points.slice(Math.ceil(entry.points.length * 0.1));
        bytes = JSON.stringify({schema: 1, saved_at: at, nodes});
      }
      if (Buffer.byteLength(bytes) > this.maxBytes) throw new Error('Temperature history storage limit');
      temporary = path.join(path.dirname(this.filename), `.temperature-history-${randomUUID()}.tmp`);
      fs.writeFileSync(temporary, bytes, {mode: 0o600, flag: 'wx'});
      fs.renameSync(temporary, this.filename);
      temporary = null;
      this.savedAt = at;
      this.status = 'ready';
      this.dirty = false;
    } catch {
      this.status = 'unavailable';
    } finally {
      if (temporary) try { fs.unlinkSync(temporary); } catch { /* A failed save leaves live history intact. */ }
    }
    return this.status;
  }
}
