import net from 'net';
import tls from 'tls';

// Minimal TLS 1.2 ClientHello used to wake "client-first" TCP proxies that stay
// silent until the client sends data. Sent with a trailing \r\n so the SMTP server
// treats it as a complete (invalid) command, flushes the 500 error, and is in a
// clean state before we send EHLO. Without \r\n the binary bytes linger in the
// server's command buffer and get prepended to EHLO, causing "bad chars" errors.
const TLS_TRIGGER = Buffer.from([
  0x16, 0x03, 0x01, 0x00, 0x2F,
  0x01, 0x00, 0x00, 0x2B,
  0x03, 0x03,
  ...Array(32).fill(0),
  0x00,
  0x00, 0x04, 0x00, 0x35, 0x00, 0x2F,
  0x01, 0x00,
]);

export class SmtpError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'SmtpError';
    this.smtpCode = code;
  }
}

export class ResponseReader {
  constructor(socket) {
    this._buf = '';
    this._waiter = null;
    this._onData = chunk => {
      this._buf += chunk.toString('binary');
      if (this._waiter && this._buf.includes('\r\n')) {
        const resolve = this._waiter;
        this._waiter = null;
        resolve();
      }
    };
    socket.on('data', this._onData);
    socket.on('end', () => {
      if (this._waiter) {
        const resolve = this._waiter;
        this._waiter = null;
        resolve();
      }
    });
    socket.on('error', err => {
      if (this._waiter) {
        this._waiter = null;
      }
    });
  }

  readLine() {
    return new Promise(resolve => {
      const idx = this._buf.indexOf('\r\n');
      if (idx !== -1) {
        const line = this._buf.slice(0, idx);
        this._buf = this._buf.slice(idx + 2);
        resolve(line);
        return;
      }
      this._waiter = () => resolve(this.readLine());
    });
  }

  async readResponse() {
    const lines = [];
    while (true) {
      const line = await this.readLine();
      lines.push(line);
      if (line.length < 4 || line[3] === ' ') break;
    }
    const code = parseInt(lines[0].slice(0, 3), 10);
    return { code, lines };
  }

  async expect(code, skipOthers = false) {
    const resp = await this.readResponse();
    if (resp.code === code) return resp;
    if (skipOthers) return this.expect(code, true);
    throw new SmtpError(
      `Expected ${code}, got ${resp.code}: ${resp.lines.join(' | ')}`,
      resp.code
    );
  }

  discard() {
    this._buf = '';
  }

  async drainUntilSilent(silenceMs) {
    while (true) {
      const silence = new Promise(r => setTimeout(r, silenceMs));
      const line = new Promise(r => { this._waiter = r; });
      const winner = await Promise.race([silence, line.then(() => 'data')]);
      if (winner !== 'data') break;
      this._waiter = null;
    }
    this._buf = '';
  }

  detach(socket) {
    socket.removeListener('data', this._onData);
  }
}

export class SmtpClient {
  constructor(config) {
    this._config = config;
  }

  send({ from, to, raw }) {
    const { host, port, secure, implicitTls, user, pass, triggerFirst, ehloFirst, ehloHost } = this._config;
    return new Promise((resolve, reject) => {
      const connectOpts = { host, port };
      let socket = implicitTls
        ? tls.connect({ ...connectOpts, servername: host, rejectUnauthorized: false })
        : net.createConnection(connectOpts);
      socket.setTimeout(30000);
      socket.on('timeout', () => {
        socket.destroy(new SmtpError(`Connection to ${host}:${port} timed out`));
      });
      socket.on('error', reject);

      const onConnect = async () => {
        socket.removeListener('error', reject);
        try {
          let reader = new ResponseReader(socket);

          let ehlo;
          if (ehloFirst) {
            socket.write(`EHLO ${ehloHost}\r\n`);
            ehlo = await reader.expect(250, true);
          } else {
            if (triggerFirst) {
              socket.write(Buffer.concat([TLS_TRIGGER, Buffer.from('\r\n')]));
              await reader.expect(220, true);
              await reader.drainUntilSilent(1500);
            } else {
              await reader.expect(220);
            }
            socket.write(`EHLO ${ehloHost}\r\n`);
            ehlo = await reader.expect(250);
          }
          const caps = ehlo.lines.map(l => l.slice(4).toUpperCase());
          const hasStarttls = caps.some(c => c.startsWith('STARTTLS'));

          if (!implicitTls && (secure || hasStarttls)) {
            socket.write('STARTTLS\r\n');
            await reader.expect(220);
            reader.detach(socket);
            socket = await new Promise((res, rej) => {
              const tlsSock = tls.connect(
                { socket, host, servername: host, rejectUnauthorized: false },
                () => res(tlsSock)
              );
              tlsSock.on('error', rej);
            });
            reader = new ResponseReader(socket);
            socket.write(`EHLO ${ehloHost}\r\n`);
            await reader.expect(250);
          }

          socket.write('AUTH LOGIN\r\n');
          await reader.expect(334);
          socket.write(Buffer.from(user).toString('base64') + '\r\n');
          await reader.expect(334);
          socket.write(Buffer.from(pass).toString('base64') + '\r\n');
          const auth = await reader.readResponse();
          if (auth.code !== 235) {
            throw new SmtpError(`AUTH failed: ${auth.code} ${auth.lines.join(' | ')}`, auth.code);
          }

          socket.write(`MAIL FROM:<${from}>\r\n`);
          await reader.expect(250);

          for (const addr of to) {
            socket.write(`RCPT TO:<${addr}>\r\n`);
            const rcpt = await reader.readResponse();
            if (rcpt.code !== 250 && rcpt.code !== 251) {
              throw new SmtpError(
                `RCPT TO <${addr}> rejected: ${rcpt.code} ${rcpt.lines.join(' | ')}`,
                rcpt.code
              );
            }
          }

          socket.write('DATA\r\n');
          await reader.expect(354);

          const dotStuffed = Buffer.from('\r\n' + raw.toString('binary'))
            .toString('binary')
            .replace(/\r\n\./g, '\r\n..');
          socket.write(Buffer.from(dotStuffed.slice(2), 'binary'));
          socket.write('\r\n.\r\n');
          await reader.expect(250);

          socket.write('QUIT\r\n');
          await reader.expect(221);

          resolve();
        } catch (err) {
          reject(err instanceof SmtpError ? err : new SmtpError(err.message));
        } finally {
          socket.destroy();
        }
      };

      socket.on(implicitTls ? 'secureConnect' : 'connect', onConnect);
    });
  }
}
