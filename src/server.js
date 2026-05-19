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
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async request => {
  if (request.params.name !== 'send_email') {
    throw new Error(`Unknown tool: ${request.params.name}`);
  }

  const args = request.params.arguments ?? {};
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
});

export async function startServer() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
