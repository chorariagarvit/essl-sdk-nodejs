// The DEVICES environment variable: the devices this deployment manages, each with its public ip:port.
//
//   DEVICES=[{"address":"203.0.113.5:4370","serial":"TBS2262800817","name":"Main gate IN","direction":"IN"},
//            {"address":"203.0.113.5:4371","serial":"TBS2262800809","name":"Main gate OUT","direction":"OUT"},
//            {"address":"192.168.1.20","serial":"TBS2262800999","name":"Warehouse"}]
//
// "address" (the IP) is required. A PUBLIC ip needs its port (several devices of one organisation share one public IP,
// the port tells them apart). A LOCAL ip (10.x, 172.16-31.x, 192.168.x, 127.x) needs no port.
// "address" is a LABEL for the device (the devices connect out to this receiver and never listen, so the receiver
// cannot dial it): the port tells several devices behind one public IP apart in API calls. The serial number is what
// the receiver uses to recognise a device. Write the whole array on one line in the .env file.
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
export const SERIAL = /^[A-Za-z0-9_-]{4,40}$/;
export const isIp = s => { const m = IPV4.exec(String(s)); return !!m && m.slice(1).every(o => Number(o) <= 255); };
// Local (private / loopback / link-local) addresses: reachable only inside a network, so one IP is one device and no port is needed.
export const isLocalIp = ip => {
  if (!isIp(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
};
// "ip" or "ip:port" -> { ip, port|null }, or null when it is neither.
export const parseAddress = s => {
  const m = /^([^:]+)(?::(\d{1,5}))?$/.exec(String(s ?? '').trim());
  if (!m || !isIp(m[1])) return null;
  const port = m[2] == null ? null : Number(m[2]);
  if (port != null && (port < 1 || port > 65535)) return null;
  return { ip: m[1], port };
};
export const isAddress = s => parseAddress(s) !== null;
export const ipOf = address => parseAddress(address)?.ip ?? String(address).split(':')[0];
// Does a public address carry its port? (a local address may omit it)
export const needsPort = address => { const p = parseAddress(address); return !!p && p.port == null && !isLocalIp(p.ip); };

export function loadDeviceMap(raw = process.env.DEVICES) {
  const empty = { list: [], byAddress: new Map(), bySerial: new Map() };
  if (!raw || !raw.trim()) return empty;
  let arr;
  try { arr = JSON.parse(raw); } catch (e) { throw new Error(`DEVICES is not valid JSON (${e.message}). Expected [{"address":"203.0.113.5:4370","serial":"TBS..."}] on one line.`); }
  if (!Array.isArray(arr)) throw new Error('DEVICES must be a JSON array');
  const map = { list: [], byAddress: new Map(), bySerial: new Map() };
  arr.forEach((d, i) => {
    const at = `DEVICES[${i}]`;
    if (!d || typeof d !== 'object') throw new Error(`${at} must be an object`);
    const p = parseAddress(d.address);
    if (!p) throw new Error(`${at}.address is required and must be an IP (192.168.1.20) or ip:port (203.0.113.5:4370); got ${JSON.stringify(d.address)}`);
    if (needsPort(d.address)) throw new Error(`${at}.address ${d.address} is a public IP, so it needs a port: ${d.address}:<port> (only local IPs may omit it)`);
    if (!SERIAL.test(String(d.serial ?? ''))) throw new Error(`${at}.serial is required (the device's serial number)`);
    if (d.direction != null && !['IN', 'OUT'].includes(d.direction)) throw new Error(`${at}.direction must be IN or OUT`);
    if (d.name != null && (typeof d.name !== 'string' || d.name.length > 60)) throw new Error(`${at}.name must be text of at most 60 characters`);
    if (map.byAddress.has(d.address.trim())) throw new Error(`${at}: address ${d.address} is listed twice`);
    if (map.bySerial.has(d.serial)) throw new Error(`${at}: serial ${d.serial} is listed twice`);
    const entry = { address: d.address.trim(), serial: d.serial, name: d.name ?? null, direction: d.direction ?? null };
    map.list.push(entry); map.byAddress.set(entry.address, entry); map.bySerial.set(entry.serial, entry);
  });
  return map;
}
