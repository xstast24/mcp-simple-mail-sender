import os from 'os';

const required = ['SMTP_HOST', 'EMAIL_USER', 'EMAIL_PASS'];
const missing = required.filter(k => !process.env[k]);
if (missing.length) throw new Error(`Missing required env vars: ${missing.join(', ')}`);

export const config = Object.freeze({
  host:         process.env.SMTP_HOST,
  port:         parseInt(process.env.SMTP_PORT ?? '587', 10),
  secure:       process.env.SMTP_SECURE === 'true',
  user:         process.env.EMAIL_USER,
  pass:         process.env.EMAIL_PASS,
  from:         process.env.EMAIL_FROM ?? process.env.EMAIL_USER,
  triggerFirst: process.env.SMTP_TRIGGER_FIRST === 'true',
  implicitTls:  process.env.SMTP_IMPLICIT_TLS === 'true',
  ehloFirst:    process.env.SMTP_EHLO_FIRST === 'true',
  ehloHost:     process.env.SMTP_EHLO_HOST ?? os.hostname(),
  sendTimeout:  parseInt(process.env.SMTP_SEND_TIMEOUT ?? '60000', 10),
});
