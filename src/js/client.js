// Runs on Steam's own web chat page, which keeps a connection to Steam open for the signed-in user.
// Sends the few messages needed to create, list or delete Workshop items over that connection. Nothing
// about the sign-in is read or returned.
//
// Steam's web form files everything as Artwork since December 2026, and app 480 has too little
// Cloud space for the images, so they are stored under app 767 (Steam Community) and published to
// app 480 from there. Message layouts: github.com/SteamDatabase/Protobufs. The approach was first
// shown by github.com/snawsdesigns/Artwork-Profiles-Uploader.
const P = __PARAMS__;
const STORE_APP = 767;
const ITEM_APP = 480;
const MULTI = 1;
const SERVICE_CALL = 151;
const PUBLISH = 7311;
const PROTO = 0x80000000;

const cm = window.g_FriendsUIApp?.m_CMInterface;
const socket = cm?.m_Socket;
const ready = !!(socket && socket.readyState === 1 && cm.m_bLoggedOn && cm.m_Session?.m_nSessionID);
if (P.op === 'status') return { ready };
if (!ready) throw new Error('The connection to Steam was interrupted. Try again.');
const steamid = String(cm.m_steamid.ConvertTo64BitString());
if (steamid !== P.steamid) throw new Error('A different account is signed in.');

// ---- Protobuf. A message is a list of [field number, type, value]; types: v varint, f fixed64, s text. ----
const varint = (out, value) => {
  let n = BigInt.asUintN(64, BigInt(value));
  for (; n > 127n; n >>= 7n) out.push(Number(n & 127n) | 128);
  out.push(Number(n));
};
const encode = (fields) => {
  const out = [];
  for (const [number, type, value] of fields) {
    varint(out, number * 8 + { v: 0, f: 1, s: 2 }[type]);
    if (type === 'v') varint(out, value);
    else if (type === 'f') for (let i = 0n; i < 8n; i++) out.push(Number((BigInt(value) >> (i * 8n)) & 255n));
    else {
      const text = new TextEncoder().encode(value);
      varint(out, text.length);
      out.push(...text);
    }
  }
  return Uint8Array.from(out);
};
/** Field number -> list of raw values: BigInt for numbers, bytes for everything with a length. */
const decode = (bytes) => {
  const fields = new Map();
  let at = 0;
  const number = () => {
    let n = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (at >= bytes.length || shift > 63n) throw new Error('Bad message');
      const b = bytes[at++];
      n |= BigInt(b & 127) << shift;
      if (b < 128) return n;
    }
  };
  const take = (length) => {
    if (length > bytes.length - at) throw new Error('Bad message');
    at += length;
    return bytes.subarray(at - length, at);
  };
  const little = (b) => b.reduceRight((n, x) => (n << 8n) | BigInt(x), 0n);
  while (at < bytes.length) {
    const tag = number();
    const wire = Number(tag & 7n);
    let value;
    if (wire === 0) value = number();
    else if (wire === 1) value = little(take(8));
    else if (wire === 5) value = little(take(4));
    else if (wire === 2) value = take(Number(number()));
    else throw new Error('Bad message');
    const key = Number(tag >> 3n);
    fields.set(key, [...(fields.get(key) || []), value]);
  }
  const first = (key) => fields.get(key)?.[0];
  return {
    bytes: first,
    all: (key) => fields.get(key) || [],
    num: (key, missing = 0) => (first(key) === undefined ? missing : Number(BigInt.asIntN(32, first(key)))),
    id: (key) => String(first(key) ?? 0n),
    text: (key) => (first(key) ? new TextDecoder().decode(first(key)) : ''),
  };
};

// ---- One message and the answer that belongs to it ----
const u32 = (b, at) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(at, true);
const unzip = async (b) =>
  new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());

const call = (type, fields, method) =>
  new Promise((ok, no) => {
    const job = String(crypto.getRandomValues(new BigUint64Array(1))[0] >> 1n);
    const head = encode([
      [1, 'f', steamid],
      [2, 'v', cm.m_Session.m_nSessionID],
      [10, 'f', job],
      ...(method ? [[12, 's', method]] : []),
    ]);
    const body = encode(fields);
    const packet = new Uint8Array(8 + head.length + body.length);
    const view = new DataView(packet.buffer);
    view.setUint32(0, (type | PROTO) >>> 0, true);
    view.setUint32(4, head.length, true);
    packet.set(head, 8);
    packet.set(body, 8 + head.length);

    const stop = () => {
      clearTimeout(timer);
      socket.removeEventListener('message', listen);
    };
    const read = async (b) => {
      if (b.length < 8) return;
      const start = 8 + u32(b, 4);
      if (start > b.length) return;
      if ((u32(b, 0) & ~PROTO) >>> 0 === MULTI) {
        const multi = decode(b.subarray(start));
        const packed = multi.bytes(2);
        if (!packed) return;
        const all = multi.num(1) ? await unzip(packed) : packed;
        for (let at = 0; at + 4 <= all.length; ) {
          const size = u32(all, at);
          await read(all.subarray(at + 4, at + 4 + size));
          at += 4 + size;
        }
        return;
      }
      const header = decode(b.subarray(8, start));
      if (header.id(11) !== job) return;
      stop();
      ok({ result: header.num(13, 2), body: decode(b.subarray(start)) });
    };
    const listen = (e) => {
      if (e.data instanceof ArrayBuffer) read(new Uint8Array(e.data)).catch(() => {});
    };
    const timer = setTimeout(() => {
      stop();
      no(new Error('Steam did not answer in time.'));
    }, 45000);
    socket.addEventListener('message', listen);
    socket.send(packet);
  });

if (P.op === 'begin') {
  const { result, body } = await call(
    SERVICE_CALL,
    [[1, 'v', STORE_APP], [2, 'v', P.size], [3, 's', P.name], [4, 's', P.sha], [5, 'v', 0]],
    'Cloud.BeginHTTPUpload#1'
  );
  return {
    result,
    https: body.num(5) === 1,
    host: body.text(3),
    path: body.text(4),
    headers: body.all(6).map((h) => [decode(h).text(1), decode(h).text(2)]),
  };
}
if (P.op === 'commit') {
  const { result, body } = await call(
    SERVICE_CALL,
    [[1, 'v', P.stored ? 1 : 0], [2, 'v', STORE_APP], [3, 's', P.sha], [4, 's', P.name]],
    'Cloud.CommitHTTPUpload#1'
  );
  return { result, committed: body.num(1) === 1 };
}
if (P.op === 'publish') {
  const { body } = await call(PUBLISH, [
    [1, 'v', STORE_APP],
    [2, 's', P.name],
    [3, 's', P.name],
    [4, 'v', ITEM_APP],
    [5, 's', P.title],
    [6, 's', ''],
    [9, 'v', 0],
    [10, 'v', P.visibility],
    [11, 'v', 0],
  ]);
  return { result: body.num(1, 2), id: body.id(2), agreement: body.num(3) === 1 };
}
if (P.op === 'list') {
  const { result, body } = await call(
    SERVICE_CALL,
    [[1, 'f', steamid], [2, 'v', ITEM_APP], [4, 'v', P.page], [5, 'v', 100], [6, 's', 'myfiles']],
    'PublishedFile.GetUserFiles#1'
  );
  const list = body.all(3).map(decode);
  return {
    result,
    more: list.length === 100,
    items: list.filter((d) => d.num(1, 1) === 1).map((d) => ({
      id: d.id(2), appid: String(ITEM_APP), image: d.text(11), title: d.text(16), app: '', long: true,
    })),
  };
}
if (P.op === 'delete') {
  const { result } = await call(SERVICE_CALL, [[1, 'f', P.id], ...(P.appid ? [[5, 'v', P.appid]] : [])], 'PublishedFile.Delete#1');
  return { result };
}
throw new Error('Unknown step');
