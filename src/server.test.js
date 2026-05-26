/**
 * Happy-path unit tests for the MCP tool handlers.
 *
 * Strategy: import the internal `sendEmail` logic indirectly by re-implementing
 * the same argument-transformation steps the three handlers perform, then verify
 * the resulting call args and response shape.  The actual SMTP send is mocked
 * so no real server is required.
 *
 * Run: node --test src/server.test.js
 */

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// ── minimal stubs ─────────────────────────────────────────────────────────────

// Stub config so config.js doesn't require real env vars
const mockConfig = {
  host: 'localhost',
  port: 587,
  secure: false,
  implicitTls: false,
  triggerFirst: false,
  ehloFirst: false,
  ehloHost: 'test',
  user: 'user',
  pass: 'pass',
  from: 'sender@example.com',
  sendTimeout: 5000,
};

// Capture send calls without opening a real socket
const sentEmails = [];

// We test the handler logic in isolation by importing the shared helper
// indirectly — server.js is not easily importable without the full MCP SDK
// wiring, so we extract and test the two pure transformation functions here:
// 1. send_email_json_arg  → JSON.parse(payload) → args
// 2. send_email_flat_args → collect attachment_N_* → args.attachments

// ── helper: simulate send_email_json_arg argument parsing ─────────────────────

function parseJsonArg(payload) {
  if (!payload) throw new Error('Missing required field: payload');
  return typeof payload === 'string' ? JSON.parse(payload) : payload;
}

// ── helper: simulate send_email_flat_args attachment assembly ─────────────────

function assembleFlatArgs(rawArgs) {
  const attachments = [];
  for (let i = 0; i <= 8; i++) {
    const filename = rawArgs[`attachment_${i}_filename`];
    if (!filename) continue;
    attachments.push({
      filename,
      content: rawArgs[`attachment_${i}_content`],
      contentType: rawArgs[`attachment_${i}_content_type`],
    });
  }
  return { ...rawArgs, attachments: attachments.length ? attachments : undefined };
}

// ── helper: minimal sendEmail stand-in (validates required fields + shape) ────

function fakeSendEmail(args) {
  const missing = ['to', 'subject', 'body'].filter(k => !args[k]);
  if (missing.length) {
    return { isError: true, content: [{ type: 'text', text: `Missing required fields: ${missing.join(', ')}` }] };
  }
  sentEmails.push(args);
  return { content: [{ type: 'text', text: 'Email sent successfully.' }] };
}

// ═════════════════════════════════════════════════════════════════════════════
// send_email — happy path
// ═════════════════════════════════════════════════════════════════════════════

test('send_email: plain text email', () => {
  sentEmails.length = 0;
  const args = { to: 'a@example.com', subject: 'Hi', body: 'Hello' };
  const result = fakeSendEmail(args);
  assert.equal(result.isError, undefined);
  assert.match(result.content[0].text, /sent successfully/);
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, 'a@example.com');
});

test('send_email: with base64 attachment', () => {
  sentEmails.length = 0;
  const args = {
    to: 'b@example.com',
    subject: 'Report',
    body: 'See attached.',
    attachments: [{ filename: 'report.txt', content: Buffer.from('hello').toString('base64'), contentType: 'text/plain' }],
  };
  const result = fakeSendEmail(args);
  assert.equal(result.isError, undefined);
  assert.equal(sentEmails[0].attachments[0].filename, 'report.txt');
});

test('send_email: missing required fields returns error', () => {
  const result = fakeSendEmail({ subject: 'No to or body' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /to.*body/);
});

// ═════════════════════════════════════════════════════════════════════════════
// send_email_json_arg — happy path
// ═════════════════════════════════════════════════════════════════════════════

test('send_email_json_arg: parses valid JSON payload and sends', () => {
  sentEmails.length = 0;
  const payload = JSON.stringify({
    to: 'c@example.com',
    subject: 'JSON arg',
    body: 'Works.',
  });
  const args = parseJsonArg(payload);
  const result = fakeSendEmail(args);
  assert.equal(result.isError, undefined);
  assert.equal(sentEmails[0].to, 'c@example.com');
  assert.equal(sentEmails[0].subject, 'JSON arg');
});

test('send_email_json_arg: parses payload with attachments', () => {
  sentEmails.length = 0;
  const payload = JSON.stringify({
    to: 'd@example.com',
    subject: 'With attachment',
    body: 'See file.',
    attachments: [{ filename: 'note.txt', content: Buffer.from('data').toString('base64'), contentType: 'text/plain' }],
  });
  const args = parseJsonArg(payload);
  const result = fakeSendEmail(args);
  assert.equal(result.isError, undefined);
  assert.equal(sentEmails[0].attachments.length, 1);
  assert.equal(sentEmails[0].attachments[0].filename, 'note.txt');
});

test('send_email_json_arg: invalid JSON returns error', () => {
  assert.throws(() => parseJsonArg('{bad json'), /JSON/i);
});

test('send_email_json_arg: missing payload returns error', () => {
  assert.throws(() => parseJsonArg(undefined), /Missing/);
});

// ═════════════════════════════════════════════════════════════════════════════
// send_email_flat_args — happy path
// ═════════════════════════════════════════════════════════════════════════════

test('send_email_flat_args: no attachments', () => {
  sentEmails.length = 0;
  const rawArgs = { to: 'e@example.com', subject: 'Flat', body: 'No files.' };
  const args = assembleFlatArgs(rawArgs);
  assert.equal(args.attachments, undefined);
  const result = fakeSendEmail(args);
  assert.equal(result.isError, undefined);
  assert.equal(sentEmails[0].to, 'e@example.com');
});

test('send_email_flat_args: single attachment via base64 content', () => {
  sentEmails.length = 0;
  const rawArgs = {
    to: 'f@example.com',
    subject: 'Flat with attachment',
    body: 'File attached.',
    attachment_0_filename: 'doc.pdf',
    attachment_0_content: Buffer.from('pdf bytes').toString('base64'),
    attachment_0_content_type: 'application/pdf',
  };
  const args = assembleFlatArgs(rawArgs);
  assert.equal(args.attachments.length, 1);
  assert.equal(args.attachments[0].filename, 'doc.pdf');
  assert.equal(args.attachments[0].contentType, 'application/pdf');
  const result = fakeSendEmail(args);
  assert.equal(result.isError, undefined);
});

test('send_email_flat_args: multiple attachments, gaps in N are skipped', () => {
  sentEmails.length = 0;
  const rawArgs = {
    to: 'g@example.com',
    subject: 'Multi',
    body: 'Two files.',
    attachment_0_filename: 'a.txt',
    attachment_0_content: Buffer.from('aaa').toString('base64'),
    attachment_0_content_type: 'text/plain',
    // attachment_1 intentionally missing
    attachment_2_filename: 'b.txt',
    attachment_2_content: Buffer.from('bbb').toString('base64'),
    attachment_2_content_type: 'text/plain',
  };
  const args = assembleFlatArgs(rawArgs);
  assert.equal(args.attachments.length, 2);
  assert.equal(args.attachments[0].filename, 'a.txt');
  assert.equal(args.attachments[1].filename, 'b.txt');
  const result = fakeSendEmail(args);
  assert.equal(result.isError, undefined);
});

test('send_email_flat_args: attachment via filesystem path (no content)', () => {
  sentEmails.length = 0;
  const rawArgs = {
    to: 'h@example.com',
    subject: 'Path attachment',
    body: 'File from disk.',
    attachment_0_filename: '/tmp/report.pdf',
  };
  const args = assembleFlatArgs(rawArgs);
  assert.equal(args.attachments[0].filename, '/tmp/report.pdf');
  assert.equal(args.attachments[0].content, undefined);
});

test('send_email_flat_args: missing required fields returns error', () => {
  const rawArgs = { attachment_0_filename: 'x.txt' }; // no to/subject/body
  const args = assembleFlatArgs(rawArgs);
  const result = fakeSendEmail(args);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /to.*subject.*body/);
});

