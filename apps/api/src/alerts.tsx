import { request } from "undici";
import type { PrismaClient } from "@prisma/client";
import type { Env } from "./env.js";
import { decryptString } from "./cryptoBox.js";
import { getEnv } from "./env.js";
import nodemailer from "nodemailer";
import { render } from "@react-email/render";
import {
  WebAppDownEmail,
  ServerAlertEmail,
  TestNotificationEmail,
  SharedHostingAlertEmail,
  ServiceRestoredEmail,
  recoveryCopy,
  type ServiceRestoredEmailProps
} from "./emailTemplates.js";

type BrandingProps = { brandingLogoUrl?: string; platformName?: string };

async function loadBrandingProps(prisma: PrismaClient): Promise<BrandingProps> {
  const branding = await prisma.brandingSettings.findFirst();
  if (!branding) return {};
  const props: BrandingProps = {};
  if (branding.platformName) props.platformName = branding.platformName;
  if (branding.logoPath) {
    const env = getEnv();
    // Append updatedAt epoch to bust mail-client image caches after logo uploads
    props.brandingLogoUrl = `${env.PUBLIC_API_URL}/branding/logo?t=${branding.updatedAt.getTime()}`;
  }
  return props;
}

type AlertVars = {
  name: string;
  url: string;
  time: string;
  httpStatus: string;
  error: string;
};

type ServerAlertVars = {
  serverName: string;
  alertType: string;
  threshold: string;
  actualValue: string;
  time: string;
  status: string;
};

function formatUtcMinute(d: Date): string {
  // 2026-01-04 13:45 UTC
  const iso = d.toISOString();
  const yyyyMmDd = iso.slice(0, 10);
  const hhMm = iso.slice(11, 16);
  return `${yyyyMmDd} ${hhMm} UTC`;
}

function renderTemplate(template: string, vars: AlertVars): string {
  return template.replace(/\{\{\s*(name|url|time|httpStatus|error)\s*\}\}/g, (_m, key: keyof AlertVars) => {
    const v = vars[key];
    return typeof v === "string" ? v : "";
  });
}

function renderServerAlertTemplate(template: string, vars: ServerAlertVars): string {
  return template.replace(/\{\{\s*(serverName|alertType|threshold|actualValue|time|status)\s*\}\}/g, (_m, key: keyof ServerAlertVars) => {
    const v = vars[key];
    return typeof v === "string" ? v : "";
  });
}

async function getOrCreateAlertTemplate(prisma: PrismaClient) {
  const existing = await prisma.alertTemplate.findFirst();
  if (existing) return existing;

  return prisma.alertTemplate.create({
    data: {
      emailSubject: "Alert: {{name}} is DOWN",
      emailBody:
        "Service is DOWN\n\nName: {{name}}\nURL: {{url}}\nTime: {{time}}\nHTTP: {{httpStatus}}\nError: {{error}}\n",
      smsBody: "ALERT: {{name}} DOWN {{time}}"
    }
  });
}

async function sendEmail(prisma: PrismaClient, env: Env, to: string, subject: string, body: string, html?: string) {
  const smtp = await prisma.smtpSettings.findFirst();
  if (!smtp) return;

  // In UI/DB we store a single boolean that means "use TLS".
  // Nodemailer has two distinct modes:
  // - implicit TLS (SMTPS) via `secure: true` (usually port 465)
  // - STARTTLS upgrade via `secure: false` + `requireTLS: true` (usually port 587)
  const useTls = smtp.secure;
  const implicitTls = useTls && smtp.port === 465;

  const transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: implicitTls,
    requireTLS: useTls && !implicitTls,
    auth:
      smtp.username && smtp.passwordEnc && smtp.passwordIv && smtp.passwordTag
        ? {
            user: smtp.username,
            pass: decryptString(
              { enc: smtp.passwordEnc, iv: smtp.passwordIv, tag: smtp.passwordTag },
              env.SSH_KEY_MASTER_SECRET
            )
          }
        : undefined
  });

  await transporter.sendMail({
    from: smtp.fromName ? `${smtp.fromName} <${smtp.fromEmail}>` : smtp.fromEmail,
    to,
    subject,
    text: body,
    ...(html ? { html } : {})
  });
}

async function sendSms(prisma: PrismaClient, env: Env, destination: string, content: string) {
  const settings = await prisma.smsSettings.findFirst();
  if (!settings || !settings.enabled || !settings.apiKeyEnc || !settings.apiKeyIv || !settings.apiKeyTag) return;

  const apiKey = decryptString(
    { enc: settings.apiKeyEnc, iv: settings.apiKeyIv, tag: settings.apiKeyTag },
    env.SSH_KEY_MASTER_SECRET
  );

  const form = new URLSearchParams({
    key: apiKey,
    destination,
    sender: settings.senderName || "smsoffice",
    content,
    urgent: "true"
  });

  // Vendor note: for POST, endpoint must end with send/
  const res = await request("https://smsoffice.ge/api/v2/send/", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded"
    },
    body: form.toString()
  });

  const text = await res.body.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`sms-office-invalid-json (${res.statusCode})`);
  }

  if (!json || json.Success !== true) {
    const msg = typeof json?.Message === "string" ? json.Message : "sms-office-failed";
    const code = typeof json?.ErrorCode === "number" ? json.ErrorCode : undefined;
    throw new Error(code !== undefined ? `${msg} (code ${code})` : msg);
  }
}

export async function sendWebAppDownAlerts(
  prisma: PrismaClient,
  env: Env,
  params: { webAppId: string; httpStatus?: number | null; error?: string | null }
) {
  const webApp = await prisma.webApp.findUnique({ where: { id: params.webAppId } });
  if (!webApp) return;

  const recipients = await prisma.alertRecipient.findMany({
    where: { method: { not: "none" } },
    include: { user: true }
  });

  if (recipients.length === 0) return;

  const template = await getOrCreateAlertTemplate(prisma);

  const vars: AlertVars = {
    name: webApp.name,
    url: webApp.url,
    time: formatUtcMinute(new Date()),
    httpStatus: params.httpStatus != null ? String(params.httpStatus) : "-",
    error: params.error ?? "-"
  };

  const subject = renderTemplate(template.emailSubject, vars);
  const smsBody = renderTemplate(template.smsBody, vars);
  const branding = await loadBrandingProps(prisma);

  await Promise.all(
    recipients.map(async (r) => {
      const method = r.method;

      if ((method === "email" || method === "both") && r.email) {
        try {
          const html = await render(<WebAppDownEmail {...vars} {...branding} />);
          const text = await render(<WebAppDownEmail {...vars} {...branding} />, { plainText: true });
          await sendEmail(prisma, env, r.email, subject, text, html);
        } catch {
          // Non-fatal for scheduler
        }
      }

      if ((method === "sms" || method === "both") && r.phone) {
        try {
          await sendSms(prisma, env, r.phone, smsBody);
        } catch {
          // Non-fatal for scheduler
        }
      }
    })
  );
}

type TestAlertKind = "generic" | "resource" | "connection";

function serverAlertSampleVars(): ServerAlertVars {
  return {
    serverName: "demo-server-01",
    alertType: "CPU",
    threshold: "90%",
    actualValue: "95%",
    time: formatUtcMinute(new Date()),
    status: "TRIGGERED"
  };
}

function webAppDownSampleVars(): AlertVars {
  return {
    name: "demo.example.com",
    url: "https://demo.example.com",
    time: formatUtcMinute(new Date()),
    httpStatus: "503",
    error: "connection refused"
  };
}

export async function sendTestAlerts(
  prisma: PrismaClient,
  env: Env,
  params: { email?: string | null; phone?: string | null; kind?: TestAlertKind }
): Promise<{
  email: { attempted: boolean; sent: boolean; error?: string };
  sms: { attempted: boolean; sent: boolean; error?: string };
}> {
  const kind: TestAlertKind = params.kind ?? "generic";
  const template = await getOrCreateAlertTemplate(prisma);
  const branding = await loadBrandingProps(prisma);

  // Build per-kind subject, html, text, smsBody
  let subject: string;
  let html: string;
  let text: string;
  let smsBody: string;

  if (kind === "resource") {
    const vars = serverAlertSampleVars();
    subject = `Alert: ${vars.serverName} - ${vars.alertType} ${vars.status}`;
    html = await render(<ServerAlertEmail {...vars} isRepeat={false} {...branding} />);
    text = await render(<ServerAlertEmail {...vars} isRepeat={false} {...branding} />, { plainText: true });
    smsBody = `ALERT: ${vars.serverName} ${vars.alertType} ${vars.status}. Threshold: ${vars.threshold}, Actual: ${vars.actualValue}`;
  } else if (kind === "connection") {
    const vars = webAppDownSampleVars();
    subject = renderTemplate(template.emailSubject, vars);
    html = await render(<WebAppDownEmail {...vars} {...branding} />);
    text = await render(<WebAppDownEmail {...vars} {...branding} />, { plainText: true });
    smsBody = renderTemplate(template.smsBody, vars);
  } else {
    // "generic" — preserve existing behavior exactly
    const vars: AlertVars = {
      name: "TEST",
      url: "-",
      time: formatUtcMinute(new Date()),
      httpStatus: "-",
      error: "test"
    };
    subject = renderTemplate(template.emailSubject, vars);
    html = await render(<TestNotificationEmail {...branding} />);
    text = await render(<TestNotificationEmail {...branding} />, { plainText: true });
    smsBody = renderTemplate(template.smsBody, vars);
  }

  const emailAttempted = !!params.email;
  const smsAttempted = !!params.phone;

  const result = {
    email: { attempted: emailAttempted, sent: false as boolean, error: undefined as string | undefined },
    sms: { attempted: smsAttempted, sent: false as boolean, error: undefined as string | undefined }
  };

  if (emailAttempted) {
    try {
      await sendEmail(prisma, env, params.email!, subject, text, html);
      result.email.sent = true;
    } catch (err) {
      result.email.error = err instanceof Error ? err.message : "email-send-failed";
    }
  }

  if (smsAttempted) {
    try {
      await sendSms(prisma, env, params.phone!, smsBody);
      result.sms.sent = true;
    } catch (err) {
      result.sms.error = err instanceof Error ? err.message : "sms-send-failed";
    }
  }

  return result;
}

export async function sendServerAlertNotification(
  prisma: PrismaClient,
  env: Env,
  params: {
    alertId: string;
    serverName: string;
    alertType: "cpu" | "ram" | "offline";
    thresholdValue: number | null;
    actualValue: number | null;
    isRepeat: boolean;
  }
): Promise<void> {
  const recipients = await prisma.alertRecipient.findMany({
    where: { method: { not: "none" } },
    include: { user: true }
  });

  if (recipients.length === 0) return;

  const alertTypeLabels: Record<string, string> = {
    cpu: "CPU",
    ram: "RAM",
    offline: "Offline"
  };

  const formatThreshold = (type: string, value: number | null): string => {
    if (value === null) return "-";
    if (type === "offline") return `${value} min`;
    return `${value}%`;
  };

  const formatActual = (type: string, value: number | null): string => {
    if (value === null) return "-";
    if (type === "offline") return "-";
    return `${value}%`;
  };

  const vars: ServerAlertVars = {
    serverName: params.serverName,
    alertType: alertTypeLabels[params.alertType] || params.alertType,
    threshold: formatThreshold(params.alertType, params.thresholdValue),
    actualValue: formatActual(params.alertType, params.actualValue),
    time: formatUtcMinute(new Date()),
    status: params.isRepeat ? "STILL ACTIVE" : "TRIGGERED"
  };

  // Use hardcoded templates for server alerts (could be made configurable later)
  const subject = renderServerAlertTemplate(
    params.isRepeat
      ? "Reminder: {{serverName}} - {{alertType}} Alert Still Active"
      : "Alert: {{serverName}} - {{alertType}} {{status}}",
    vars
  );

  const smsBody = renderServerAlertTemplate(
    params.isRepeat
      ? "REMINDER: {{serverName}} {{alertType}} alert still active. {{threshold}} threshold"
      : "ALERT: {{serverName}} {{alertType}} {{status}}. Threshold: {{threshold}}, Actual: {{actualValue}}",
    vars
  );

  const branding = await loadBrandingProps(prisma);

  await Promise.all(
    recipients.map(async (r) => {
      const method = r.method;

      if ((method === "email" || method === "both") && r.email) {
        try {
          const html = await render(<ServerAlertEmail {...vars} isRepeat={params.isRepeat} {...branding} />);
          const text = await render(<ServerAlertEmail {...vars} isRepeat={params.isRepeat} {...branding} />, { plainText: true });
          await sendEmail(prisma, env, r.email, subject, text, html);
        } catch {
          // Non-fatal
        }
      }

      if ((method === "sms" || method === "both") && r.phone) {
        try {
          await sendSms(prisma, env, r.phone, smsBody);
        } catch {
          // Non-fatal
        }
      }
    })
  );
}

/**
 * Dispatch email + SMS notifications for a CyberPanel service alert fire or
 * resolution.
 *
 * Called by the CyberPanel alert evaluator after transitioning a
 * SharedHostingAlert row from "pending" → "active" (fire) or
 * "active" → "resolved" (resolve). One notification per state change — the
 * evaluator does NOT call this on every sync cycle once already active.
 *
 * Message texts:
 *   fire:    "ALERT: CyberPanel service <name> inactive on <server>"
 *   resolve: "RESOLVED: CyberPanel service <name> recovered on <server>"
 */
export async function sendSharedHostingAlertNotification(
  prisma: PrismaClient,
  env: Env,
  params: {
    serverName: string;
    serviceName: string;
    alertStatus: "active" | "resolved";
  }
): Promise<void> {
  const recipients = await prisma.alertRecipient.findMany({
    where: { method: { not: "none" } },
    include: { user: true }
  });

  if (recipients.length === 0) return;

  const time = formatUtcMinute(new Date());
  const isResolved = params.alertStatus === "resolved";

  const emailSubject = isResolved
    ? `RESOLVED: CyberPanel service ${params.serviceName} recovered on ${params.serverName}`
    : `ALERT: CyberPanel service ${params.serviceName} inactive on ${params.serverName}`;

  const smsBody = isResolved
    ? `RESOLVED: CyberPanel service ${params.serviceName} recovered on ${params.serverName}`
    : `ALERT: CyberPanel service ${params.serviceName} inactive on ${params.serverName}`;

  const branding = await loadBrandingProps(prisma);

  await Promise.all(
    recipients.map(async (r) => {
      const method = r.method;

      if ((method === "email" || method === "both") && r.email) {
        try {
          const html = await render(
            <SharedHostingAlertEmail
              serverName={params.serverName}
              serviceName={params.serviceName}
              alertStatus={params.alertStatus}
              time={time}
              {...branding}
            />
          );
          const text = await render(
            <SharedHostingAlertEmail
              serverName={params.serverName}
              serviceName={params.serviceName}
              alertStatus={params.alertStatus}
              time={time}
              {...branding}
            />,
            { plainText: true }
          );
          await sendEmail(prisma, env, r.email, emailSubject, text, html);
        } catch {
          // Non-fatal
        }
      }

      if ((method === "sms" || method === "both") && r.phone) {
        try {
          await sendSms(prisma, env, r.phone, smsBody);
        } catch {
          // Non-fatal
        }
      }
    })
  );
}

/* ────────────────────────────────────────────────────────────────────────
 * "Service restored" notifications — EMAIL ONLY (no SMS, by product decision).
 *
 * CALLER CONTRACT (the scheduler owns all of this; these functions are dumb):
 *   1. Only call for an incident the operator was actually told about, i.e.
 *      the caller has verified `lastNotifiedAt IS NOT NULL`.
 *   2. Idempotency is the caller's job. The caller must already have won the
 *      race with `updateMany({ where: { id, recoveryNotifiedAt: null },
 *      data: { recoveryNotifiedAt: now } })` and seen `count === 1`.
 *      These functions do NOT dedupe and WILL send on every call.
 *   3. They never throw and never touch the database except to read
 *      recipients/SMTP/branding. A failed send is logged (no secrets) and
 *      reflected in the returned counts; it is NOT retried, so the caller
 *      should not un-claim recoveryNotifiedAt on `failed > 0`.
 *   4. `RECOVERY_EMAILS_ENABLED=false` makes every function a no-op.
 * ──────────────────────────────────────────────────────────────────────── */

export type RecoveryNotifyResult = {
  /** Why nothing was attempted, if so. */
  skipped?: "disabled" | "no_recipients" | "no_email_recipients" | "error";
  /** Email recipients we tried. */
  attempted: number;
  /** sendEmail resolved. NOTE: sendEmail returns silently when no SMTP row exists, so this can over-count in that case. */
  sent: number;
  failed: number;
};

/** "45s" is shown as "under 1m"; 72m -> "1h 12m"; 26h5m -> "1d 2h 5m". Negative spans clamp to 0. */
export function formatDowntime(triggeredAt: Date, resolvedAt: Date): string {
  const ms = resolvedAt.getTime() - triggeredAt.getTime();
  if (!Number.isFinite(ms) || ms < 60_000) return "under 1m";
  const totalMin = Math.floor(ms / 60_000);
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  const parts: string[] = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0) parts.push(`${h}h`);
  if (m > 0 || parts.length === 0) parts.push(`${m}m`);
  return parts.join(" ");
}

type RecoveryRenderInput = Omit<ServiceRestoredEmailProps, "downSince" | "restoredAt" | "downtime" | keyof BrandingProps> & {
  triggeredAt: Date;
  resolvedAt: Date;
};

/** Pure render step (also used by the preview script). Subject has control chars stripped. */
export async function renderRecoveryEmail(
  input: RecoveryRenderInput,
  branding: BrandingProps
): Promise<{ subject: string; html: string; text: string }> {
  const { triggeredAt, resolvedAt, ...rest } = input;
  const props: ServiceRestoredEmailProps = {
    ...rest,
    ...branding,
    downSince: formatUtcMinute(triggeredAt),
    restoredAt: formatUtcMinute(resolvedAt),
    downtime: formatDowntime(triggeredAt, resolvedAt)
  };
  const html = await render(<ServiceRestoredEmail {...props} />);
  const text = await render(<ServiceRestoredEmail {...props} />, { plainText: true });
  // eslint-disable-next-line no-control-regex
  const subject = recoveryCopy(props).subject.replace(/[\u0000-\u001f\u007f]+/g, " ");
  return { subject, html, text };
}

async function dispatchRecoveryEmail(
  prisma: PrismaClient,
  env: Env,
  logCtx: { kind: string; refId: string },
  input: RecoveryRenderInput
): Promise<RecoveryNotifyResult> {
  const result: RecoveryNotifyResult = { attempted: 0, sent: 0, failed: 0 };
  try {
    if (!env.RECOVERY_EMAILS_ENABLED) return { ...result, skipped: "disabled" };

    // Same recipient query as the three existing dispatchers.
    const recipients = await prisma.alertRecipient.findMany({
      where: { method: { not: "none" } },
      include: { user: true }
    });
    if (recipients.length === 0) return { ...result, skipped: "no_recipients" };

    const emailRecipients = recipients.filter((r) => (r.method === "email" || r.method === "both") && r.email);
    if (emailRecipients.length === 0) return { ...result, skipped: "no_email_recipients" };

    const branding = await loadBrandingProps(prisma);
    const { subject, html, text } = await renderRecoveryEmail(input, branding);

    result.attempted = emailRecipients.length;
    await Promise.all(
      emailRecipients.map(async (r) => {
        try {
          await sendEmail(prisma, env, r.email!, subject, text, html);
          result.sent += 1;
        } catch (err) {
          result.failed += 1;
          // Log class + short message only: never recipient address, SMTP creds or stack.
          console.error("[recovery-email] send failed", {
            kind: logCtx.kind,
            refId: logCtx.refId,
            error: err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : "unknown"
          });
        }
      })
    );
    return result;
  } catch (err) {
    console.error("[recovery-email] dispatch failed", {
      kind: logCtx.kind,
      refId: logCtx.refId,
      error: err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : "unknown"
    });
    return { ...result, skipped: "error" };
  }
}

/** Server offline / CPU / RAM alert cleared. `alertId` is used for log correlation only. */
export async function sendServerAlertRecoveryNotification(
  prisma: PrismaClient,
  env: Env,
  params: {
    alertId: string;
    serverName: string;
    alertType: "cpu" | "ram" | "offline";
    triggeredAt: Date;
    resolvedAt: Date;
    thresholdValue: number | null;
    actualValue: number | null;
  }
): Promise<RecoveryNotifyResult> {
  const kind = params.alertType === "offline" ? "server_offline" : params.alertType === "cpu" ? "server_cpu" : "server_ram";
  return dispatchRecoveryEmail(prisma, env, { kind, refId: params.alertId }, {
    kind,
    name: params.serverName,
    threshold: params.thresholdValue === null ? "-" : `${params.thresholdValue}%`,
    valueAtTrigger: params.actualValue === null ? "-" : `${params.actualValue}%`,
    triggeredAt: params.triggeredAt,
    resolvedAt: params.resolvedAt
  });
}

/** Web-app uptime incident closed. `incidentId` is used for log correlation only. */
export async function sendWebAppRecoveryNotification(
  prisma: PrismaClient,
  env: Env,
  params: {
    incidentId: string;
    webAppName: string;
    url: string;
    triggeredAt: Date;
    resolvedAt: Date;
    httpStatus?: number | null;
    error?: string | null;
  }
): Promise<RecoveryNotifyResult> {
  return dispatchRecoveryEmail(prisma, env, { kind: "webapp_down", refId: params.incidentId }, {
    kind: "webapp_down",
    name: params.webAppName,
    url: params.url,
    httpStatus: params.httpStatus != null ? String(params.httpStatus) : "-",
    error: params.error ?? "-",
    triggeredAt: params.triggeredAt,
    resolvedAt: params.resolvedAt
  });
}
