export const FRAME = { data: 0, attach: 1, resize: 2, status: 3, detached: 4, exited: 5, control: 6 };

export function frame(type, payload = '') {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
  const out = Buffer.allocUnsafe(5 + body.length);
  out[0] = type;
  out.writeUInt32BE(body.length, 1);
  body.copy(out, 5);
  return out;
}

export function readFrames(socket, onFrame) {
  let chunks = [], total = 0;
  socket.on('data', chunk => {
    if (!chunk.length) return;
    let buf, off = 0;
    if (!chunks.length) buf = chunk;
    else {
      chunks.push(chunk); total += chunk.length;
      if (total < 5) return;
      const head = chunks[0].length >= 5 ? chunks[0] : (chunks = [Buffer.concat(chunks, total)])[0];
      if (total < 5 + head.readUInt32BE(1)) return;
      buf = chunks.length === 1 ? head : Buffer.concat(chunks, total);
      chunks = []; total = 0;
    }
    while (buf.length - off >= 5) {
      const len = buf.readUInt32BE(off + 1);
      if (buf.length - off < 5 + len) break;
      const type = buf[off], body = buf.subarray(off + 5, off + 5 + len);
      off += 5 + len;
      onFrame(type, body);
    }
    if (off < buf.length) { const rem = off ? buf.subarray(off) : buf; chunks = [rem]; total = rem.length; }
  });
}

export const json = body => JSON.parse(body.toString('utf8'));
