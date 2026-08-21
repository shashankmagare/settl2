import { Resend } from "resend";
import { logger } from "./logger.js";

let _resend = null;
function getResend() {
  if (!_resend) {
    _resend = new Resend(process.env.RESEND_API_KEY);
  }
  return _resend;
}

const FRONTEND_URL =
  process.env.FRONTEND_URL ||
  "https://settl-frontend-route-shashankmagare-dev.apps.rm1.0a51.p1.openshiftapps.com";

/**
 * Build a clean HTML email body for a payment reminder.
 *
 * @param {string} groupName — the expense group name
 * @param {Array<{fromEmail: string, toEmail: string, amount: number}>} transactions
 *   — the unsettled transactions relevant to the recipient
 * @param {"debtor"|"creditor"} role — whether the recipient owes or is owed
 * @returns {string} HTML string
 */
function buildEmailHtml(groupName, transactions, role) {
  const rows = transactions
    .map(
      (t) =>
        `<tr>
          <td style="padding:10px 14px;border-bottom:1px solid #eee;color:#333;">${t.fromEmail}</td>
          <td style="padding:10px 14px;border-bottom:1px solid #eee;color:#333;">→</td>
          <td style="padding:10px 14px;border-bottom:1px solid #eee;color:#333;">${t.toEmail}</td>
          <td style="padding:10px 14px;border-bottom:1px solid #eee;color:#333;font-weight:600;">₹${t.amount.toFixed(2)}</td>
        </tr>`
    )
    .join("");

  const headline =
    role === "debtor"
      ? "You have pending payments"
      : "You are owed money";

  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#f5f1ec;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f1ec;padding:32px 0;">
    <tr>
      <td align="center">
        <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.06);">
          <!-- Header -->
          <tr>
            <td style="background:linear-gradient(135deg,#7c5c3e 0%,#a17a4e 100%);padding:28px 32px;text-align:center;">
              <h1 style="margin:0;font-size:22px;color:#ffffff;font-weight:700;">🔔 Settl Reminder</h1>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding:28px 32px;">
              <p style="margin:0 0 6px;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:0.6px;font-weight:600;">Group</p>
              <p style="margin:0 0 20px;font-size:20px;color:#333;font-weight:700;">${groupName}</p>
              <p style="margin:0 0 18px;font-size:15px;color:#555;">${headline}. Here are the pending settlements:</p>
              <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-bottom:24px;">
                <tr style="background:#f9f6f2;">
                  <th style="padding:10px 14px;text-align:left;font-size:12px;color:#888;text-transform:uppercase;letter-spacing:0.5px;">From</th>
                  <th style="padding:10px 14px;text-align:left;font-size:12px;color:#888;"></th>
                  <th style="padding:10px 14px;text-align:left;font-size:12px;color:#888;text-transform:uppercase;letter-spacing:0.5px;">To</th>
                  <th style="padding:10px 14px;text-align:left;font-size:12px;color:#888;text-transform:uppercase;letter-spacing:0.5px;">Amount</th>
                </tr>
                ${rows}
              </table>
              <a href="${FRONTEND_URL}" style="display:inline-block;background:#7c5c3e;color:#fff;padding:12px 28px;border-radius:10px;text-decoration:none;font-weight:600;font-size:14px;">Open Settl →</a>
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="padding:18px 32px;text-align:center;border-top:1px solid #eee;">
              <p style="margin:0;font-size:12px;color:#aaa;">Sent by Settl • You're receiving this because you have unsettled balances.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Send a payment reminder email to a single recipient.
 *
 * @param {string} toEmail — the recipient's email address
 * @param {string} groupName — the expense group name
 * @param {Array<{fromEmail: string, toEmail: string, amount: number}>} transactions
 * @param {"debtor"|"creditor"} role
 * @returns {Promise<{success: boolean, error?: string}>}
 */
export async function sendReminderEmail(toEmail, groupName, transactions, role) {
  if (!process.env.RESEND_API_KEY) {
    logger.warn("RESEND_API_KEY not configured — skipping email send");
    return { success: false, error: "RESEND_API_KEY not configured" };
  }

  try {
    const { data, error } = await getResend().emails.send({
      from: "Settl Reminders <reminder@auth.pranilshripad.me>",
      to: toEmail,
      subject: `🔔 Payment Reminder: ${groupName}`,
      html: buildEmailHtml(groupName, transactions, role),
    });

    if (error) {
      logger.error({ err: error, toEmail, groupName }, "Resend API error");
      return { success: false, error: error.message };
    }

    logger.info({ emailId: data?.id, toEmail, groupName }, "Reminder email sent");
    return { success: true };
  } catch (err) {
    logger.error({ err, toEmail, groupName }, "Failed to send reminder email");
    return { success: false, error: err.message };
  }
}
