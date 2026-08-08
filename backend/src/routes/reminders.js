import { Router } from "express";
import { supabase } from "../db.js";
import { requireAuth, requireGroupMember } from "../middleware/auth.js";
import { logger } from "../logger.js";
import { computeBalances, settleDebts } from "../settlement/calculator.js";
import { sendReminderEmail } from "../email.js";

const router = Router();

// POST /groups/:id/remind — send payment reminder emails to a specific debtor (or all debtors)
router.post("/:id/remind", requireAuth, requireGroupMember, async (req, res) => {
  try {
    const groupId = req.params.id;
    const { debtorId } = req.body; // optional: target a specific debtor

    // Fetch group info
    const { data: group, error: groupErr } = await supabase
      .from("groups")
      .select("id, name")
      .eq("id", groupId)
      .single();

    if (groupErr || !group) {
      return res.status(404).json({ error: "Group not found" });
    }

    // Fetch active members, expenses, and paid settlements
    const [memRes, expRes, setRes] = await Promise.all([
      supabase.from("group_members").select("profile_id, email").eq("group_id", groupId).eq("status", "active"),
      supabase.from("expenses").select("*").eq("group_id", groupId),
      supabase.from("settlements").select("*").eq("group_id", groupId).eq("status", "paid"),
    ]);

    const members = (memRes.data || []).filter((m) => m.profile_id);
    const memberIds = members.map((m) => m.profile_id);

    if (memberIds.length === 0) {
      return res.status(200).json({ message: "No active members", emailsSent: 0 });
    }

    // Build profile_id → email lookup
    const emailMap = new Map();
    for (const m of members) {
      if (m.email) emailMap.set(m.profile_id, m.email);
    }

    const balances = computeBalances(expRes.data || [], memberIds, setRes.data || []);
    const transactions = settleDebts(balances);

    if (transactions.length === 0) {
      return res.status(200).json({ message: "All settled — no reminders needed", emailsSent: 0 });
    }

    // Enrich transactions with emails
    const enrichedTransactions = transactions.map((t) => ({
      from: t.from,
      to: t.to,
      amount: t.amount,
      fromEmail: emailMap.get(t.from) || t.from,
      toEmail: emailMap.get(t.to) || t.to,
    }));

    // Determine which members to notify
    let targetMemberIds;
    if (debtorId) {
      // Send only to the specific debtor and the creditors they owe
      const debtorTransactions = transactions.filter((t) => t.from === debtorId);
      if (debtorTransactions.length === 0) {
        return res.status(200).json({ message: "This member has no pending debts", emailsSent: 0 });
      }
      targetMemberIds = new Set([debtorId]);
      for (const t of debtorTransactions) {
        targetMemberIds.add(t.to);
      }
    } else {
      // Send to everyone involved
      targetMemberIds = new Set();
      for (const t of transactions) {
        targetMemberIds.add(t.from);
        targetMemberIds.add(t.to);
      }
    }

    const debtorIds = new Set(transactions.map((t) => t.from));
    let emailsSent = 0;
    let emailsFailed = 0;

    for (const memberId of targetMemberIds) {
      const memberEmail = emailMap.get(memberId);
      if (!memberEmail) continue;

      const relevantTransactions = enrichedTransactions.filter(
        (t) => t.from === memberId || t.to === memberId
      );

      const role = debtorIds.has(memberId) ? "debtor" : "creditor";

      const result = await sendReminderEmail(memberEmail, group.name, relevantTransactions, role);
      if (result.success) {
        emailsSent++;
      } else {
        emailsFailed++;
      }
    }

    logger.info({ groupId, emailsSent, emailsFailed, debtorId: debtorId || "all" }, "Reminder emails sent via API");

    return res.status(200).json({
      message: `Reminder sent successfully`,
      emailsSent,
      emailsFailed,
    });
  } catch (err) {
    logger.error({ err }, "Exception in POST /groups/:id/remind");
    return res.status(500).json({ error: "Failed to send reminders" });
  }
});

export default router;
