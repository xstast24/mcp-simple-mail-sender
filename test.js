#!/usr/bin/env node
// Quick SMTP send test — run directly: node test.js
// Reads the same env vars as the MCP server.
import { SmtpClient } from './src/smtp.js';
import nodemailer from 'nodemailer';

const config = {
  host:         process.env.SMTP_HOST        ?? 'localhost',
  port:         parseInt(process.env.SMTP_PORT ?? '587', 10),
  secure:       process.env.SMTP_SECURE       === 'true',
  implicitTls:  process.env.SMTP_IMPLICIT_TLS === 'true',
  triggerFirst: process.env.SMTP_TRIGGER_FIRST === 'true',
  triggerDelay: parseInt(process.env.SMTP_TRIGGER_DELAY ?? '1500', 10),
  ehloFirst:    process.env.SMTP_EHLO_FIRST   === 'true',
  user:         process.env.EMAIL_USER,
  pass:         process.env.EMAIL_PASS,
  from:         process.env.EMAIL_FROM ?? process.env.EMAIL_USER,
};

const to   = process.argv[2] ?? process.env.EMAIL_USER;
const subj = process.argv[3] ?? 'SMTP test';
const body = process.argv[4] ?? 'Test message from test.js';

console.log(`Sending to ${to} via ${config.host}:${config.port}`);
console.log(`Flags: implicitTls=${config.implicitTls} triggerFirst=${config.triggerFirst} ehloFirst=${config.ehloFirst} triggerDelay=${config.triggerDelay}`);

const transport = nodemailer.createTransport({ name: 'capture', version: '1.0', send(mail, cb) {
  const chunks = [];
  mail.message.createReadStream().on('data', c => chunks.push(c)).on('end', () => {
    const env = mail.message.getEnvelope();
    new SmtpClient(config).send({ from: env.from, to: env.to, raw: Buffer.concat(chunks) })
      .then(() => { console.log('OK - email sent'); })
      .catch(err => { console.error('FAIL:', err.message); process.exit(1); });
    cb(null, {});
  });
}});

transport.sendMail({ from: config.from, to, subject: subj, text: body }).catch(err => {
  console.error('Compile error:', err.message);
  process.exit(1);
});
