import dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { computeBalances, settleDebts } from "./src/settlement/calculator.js";
import { sendReminderEmail } from "./src/email.js";

dotenv.config();

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
const webhookUrl = process.env.WEBHOOK_URL;
const cooldownHours = Number(process.env.REMINDER_COOLDOWN_HOURS || 24);

if (!supabaseUrl || !supabaseServiceKey) {
  console.error(JSON.stringify({
    level: "error",
    time: new Date().toISOString(),
    message: "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variable",
  }));
  process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseServiceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

async function runReminderJob() {
  const now = new Date();
  console.log(JSON.stringify({
    level: "info",
    time: now.toISOString(),
    message: "Starting scheduled Settl reminder job execution...",
  }));

  // 1. Fetch all groups
  const { data: groups, error: groupErr } = await supabase
    .from("groups")
    .select("id, name, last_reminded_at");

  if (groupErr) {
    console.error(JSON.stringify({
      level: "error",
      time: new Date().toISOString(),
      error: groupErr.message,
      message: "Failed to fetch groups for reminder job",
    }));
    process.exit(1);
  }

  let remindersSent = 0;
  let emailsSent = 0;
  let emailsFailed = 0;
  let groupsSkipped = 0;

  for (const group of groups || []) {
    // 2. Cooldown check
    if (group.last_reminded_at) {
      const lastReminded = new Date(group.last_reminded_at);
      const hoursSince = (now.getTime() - lastReminded.getTime()) / (1000 * 60 * 60);

      if (hoursSince < cooldownHours) {
        groupsSkipped++;
        console.log(JSON.stringify({
          level: "debug",
          time: new Date().toISOString(),
          groupId: group.id,
          groupName: group.name,
          hoursSinceLastReminder: hoursSince.toFixed(2),
          cooldownHours,
          message: "Skipping group reminder due to cooldown",
        }));
        continue;
      }
    }

    // 3. Fetch active members, expenses, and paid settlements
    const [memRes, expRes, setRes] = await Promise.all([
      supabase.from("group_members").select("profile_id, email").eq("group_id", group.id).eq("status", "active"),
      supabase.from("expenses").select("*").eq("group_id", group.id),
      supabase.from("settlements").select("*").eq("group_id", group.id).eq("status", "paid"),
    ]);

    const members = (memRes.data || []).filter((m) => m.profile_id);
    const memberIds = members.map((m) => m.profile_id);
    if (memberIds.length === 0) continue;

    // Build profile_id → email lookup map
    const emailMap = new Map();
    for (const m of members) {
      if (m.email) emailMap.set(m.profile_id, m.email);
    }

    const balances = computeBalances(expRes.data || [], memberIds, setRes.data || []);
    const transactions = settleDebts(balances);

    if (transactions.length === 0) {
      console.log(JSON.stringify({
        level: "debug",
        time: new Date().toISOString(),
        groupId: group.id,
        groupName: group.name,
        message: "No unsettled balances found for group — skipping (all settled!)",
      }));
      continue;
    }

    // Enrich transactions with email addresses for display
    const enrichedTransactions = transactions.map((t) => ({
      from: t.from,
      to: t.to,
      amount: t.amount,
      fromEmail: emailMap.get(t.from) || t.from,
      toEmail: emailMap.get(t.to) || t.to,
    }));

    // Determine which members are involved in unsettled transactions
    const involvedMemberIds = new Set();
    for (const t of transactions) {
      involvedMemberIds.add(t.from); // debtor
      involvedMemberIds.add(t.to);   // creditor
    }

    // Determine role for each involved member
    const debtorIds = new Set(transactions.map((t) => t.from));
    const creditorIds = new Set(transactions.map((t) => t.to));

    // Log the reminder summary
    console.log(JSON.stringify({
      level: "info",
      time: now.toISOString(),
      groupId: group.id,
      groupName: group.name,
      message: `[REMINDER] Group '${group.name}' has ${transactions.length} pending settlement(s)`,
      transactions: enrichedTransactions,
      involvedMembers: [...involvedMemberIds].map((id) => emailMap.get(id) || id),
    }));

    // 4. Send real email reminders to each involved member
    for (const memberId of involvedMemberIds) {
      const memberEmail = emailMap.get(memberId);
      if (!memberEmail) {
        console.log(JSON.stringify({
          level: "warn",
          time: new Date().toISOString(),
          groupId: group.id,
          memberId,
          message: "No email found for member — skipping email send",
        }));
        continue;
      }

      // Filter transactions relevant to this member
      const relevantTransactions = enrichedTransactions.filter(
        (t) => t.from === memberId || t.to === memberId
      );

      const role = debtorIds.has(memberId) ? "debtor" : "creditor";

      const result = await sendReminderEmail(
        memberEmail,
        group.name,
        relevantTransactions,
        role
      );

      if (result.success) {
        emailsSent++;
      } else {
        emailsFailed++;
      }
    }

    // 5. Send webhook if configured (kept for backward compatibility)
    if (webhookUrl) {
      try {
        const textMessage = `🔔 *Settl Payment Reminder for ${group.name}*\n` +
          `There are ${transactions.length} pending settlement(s):\n` +
          enrichedTransactions.map((t) => `- ${t.fromEmail} owes ${t.toEmail}: ₹${t.amount}`).join("\n");

        await fetch(webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: textMessage }),
        });
      } catch (webhookErr) {
        console.error(JSON.stringify({
          level: "error",
          time: new Date().toISOString(),
          groupId: group.id,
          error: webhookErr.message,
          message: "Failed to post reminder to WEBHOOK_URL",
        }));
      }
    }

    // 6. Update last_reminded_at timestamp
    const { error: updateErr } = await supabase
      .from("groups")
      .update({ last_reminded_at: now.toISOString() })
      .eq("id", group.id);

    if (updateErr) {
      console.error(JSON.stringify({
        level: "error",
        time: new Date().toISOString(),
        groupId: group.id,
        error: updateErr.message,
        message: "Failed to update last_reminded_at timestamp",
      }));
    } else {
      remindersSent++;
    }
  }

  console.log(JSON.stringify({
    level: "info",
    time: new Date().toISOString(),
    remindersSent,
    emailsSent,
    emailsFailed,
    groupsSkipped,
    message: "Completed scheduled Settl reminder job execution.",
  }));
}

runReminderJob().catch((err) => {
  console.error(JSON.stringify({
    level: "fatal",
    time: new Date().toISOString(),
    error: err.message,
    stack: err.stack,
    message: "Uncaught error during reminder job",
  }));
  process.exit(1);
});
