import fs from 'fs/promises';
import path from 'path';
import nodemailer from 'nodemailer';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { config } from './config.js';
import { SmtpClient } from './smtp.js';

function compileEmail(options) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const transport = nodemailer.createTransport({
      name: 'capture',
      version: '1.0',
      send(mail, callback) {
        const envelope = mail.message.getEnvelope();
        mail.message.createReadStream()
          .on('data', c => chunks.push(c))
          .on('end', () => {
            resolve({ envelope, raw: Buffer.concat(chunks) });
            callback(null, {});
          })
          .on('error', err => {
            reject(err);
            callback(err);
          });
      },
    });
    transport.sendMail(options).catch(reject);
  });
}

async function resolveAttachment(a) {
  if (a.content !== undefined) {
    return {
      filename: path.basename(a.filename),
      content: Buffer.from(a.content, 'base64'),
      contentType: a.contentType,
    };
  }
  // No content provided — read from filesystem using filename as path
  const data = await fs.readFile(a.filename);
  return {
    filename: path.basename(a.filename),
    content: data,
    contentType: a.contentType,
  };
}

const server = new Server(
  { name: 'mcp-simple-mail-sender', version: '1.0.0' },
  { capabilities: { tools: {} } }
);

// Build flat attachment properties for send_email_flat schema (0..8)
const FLAT_ATTACHMENT_PROPS = {};
for (let i = 0; i <= 8; i++) {
  FLAT_ATTACHMENT_PROPS[`attachment_${i}_filename`] = {
    type: 'string',
    description: `Attachment ${i}: display filename, or filesystem path if content is omitted.`,
  };
  FLAT_ATTACHMENT_PROPS[`attachment_${i}_content`] = {
    type: 'string',
    description: `Attachment ${i}: base64-encoded content. Omit to read from filesystem path in filename.`,
  };
  FLAT_ATTACHMENT_PROPS[`attachment_${i}_content_type`] = {
    type: 'string',
    description: `Attachment ${i}: MIME type, e.g. application/pdf`,
  };
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'send_email',
      description: 'Send an email via SMTP',
      inputSchema: {
        type: 'object',
        required: ['to', 'subject', 'body'],
        properties: {
          to: {
            type: 'string',
            description: 'Recipient(s), comma-separated',
          },
          subject: { type: 'string' },
          body: {
            type: 'string',
            description: 'Email body (plain text or HTML)',
          },
          html: {
            type: 'boolean',
            description: 'Set true if body is HTML',
          },
          cc: {
            type: 'string',
            description: 'CC recipients, comma-separated',
          },
          attachments: {
            type: 'array',
            items: {
              type: 'object',
              required: ['filename'],
              properties: {
                filename: {
                  type: 'string',
                  description:
                    'Filename for the attachment. If content is omitted, this is treated as a filesystem path to read from.',
                },
                content: {
                  type: 'string',
                  description: 'Base64-encoded file content. If omitted, filename is used as a filesystem path.',
                },
                contentType: {
                  type: 'string',
                  description: 'MIME type, e.g. application/pdf',
                },
              },
            },
          },
        },
      },
    },
    {
      name: 'send_email_json_arg',
      description: 'Send an email by passing the full argument structure as a single JSON string. Useful when the entire payload is constructed or templated as one value before the tool call.',
      inputSchema: {
        type: 'object',
        required: ['payload'],
        properties: {
          payload: {
            type: 'string',
            description: 'JSON string with the same structure as send_email (to, subject, body, html, cc, attachments).',
          },
        },
      },
    },
    {
      name: 'send_email_flat_args',
      description: 'Send an email using a fully flat argument structure. Attachments are passed as individual top-level fields (attachment_0_filename, attachment_0_content, attachment_0_content_type … up to attachment_8_*). Useful when nested arguments are not supported, e.g. in some YAML-based pipeline tools with limited templating.',
      inputSchema: {
        type: 'object',
        required: ['to', 'subject', 'body'],
        properties: {
          to: { type: 'string', description: 'Recipient(s), comma-separated' },
          subject: { type: 'string' },
          body: { type: 'string', description: 'Email body (plain text or HTML)' },
          html: { type: 'boolean', description: 'Set true if body is HTML' },
          cc: { type: 'string', description: 'CC recipients, comma-separated' },
          ...FLAT_ATTACHMENT_PROPS,
        },
      },
    },
  ],
}));

// ── shared send helper ────────────────────────────────────────────────────────

async function sendEmail(args) {
  const missing = ['to', 'subject', 'body'].filter(k => !args[k]);
  if (missing.length) {
    return {
      content: [{ type: 'text', text: `Missing required fields: ${missing.join(', ')}` }],
      isError: true,
    };
  }

  try {
    const attachments = args.attachments
      ? await Promise.all(args.attachments.map(resolveAttachment))
      : undefined;

    const mailOptions = {
      from: config.from,
      to: args.to,
      cc: args.cc,
      subject: args.subject,
      [args.html ? 'html' : 'text']: args.body,
      attachments,
    };

    const { envelope, raw } = await compileEmail(mailOptions);
    await Promise.race([
      new SmtpClient(config).send({ from: envelope.from, to: envelope.to, raw }),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`Send timed out after ${config.sendTimeout}ms`)), config.sendTimeout)),
    ]);

    return { content: [{ type: 'text', text: 'Email sent successfully.' }] };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Failed to send email: ${err.message}` }],
      isError: true,
    };
  }
}

// ── request handlers ──────────────────────────────────────────────────────────

server.setRequestHandler(CallToolRequestSchema, async request => {
  const { name, arguments: rawArgs = {} } = request.params;

  if (name === 'send_email') {
    return sendEmail(rawArgs);
  }

  if (name === 'send_email_json_arg') {
    const { payload } = rawArgs;
    if (!payload) {
      return { content: [{ type: 'text', text: 'Missing required field: payload' }], isError: true };
    }
    let args;
    try {
      args = typeof payload === 'string' ? JSON.parse(payload) : payload;
    } catch {
      return { content: [{ type: 'text', text: 'Invalid JSON in payload field' }], isError: true };
    }
    return sendEmail(args);
  }

  if (name === 'send_email_flat_args') {
    // Assemble attachments from flat attachment_N_* keys (N = 0..8)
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
    return sendEmail({ ...rawArgs, attachments: attachments.length ? attachments : undefined });
  }

  throw new Error(`Unknown tool: ${name}`);
});

export async function startServer() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
