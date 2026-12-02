import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const read = name => readFileSync(new URL("../userscripts/giveaway/src/" + name, import.meta.url), "utf8");
const commandSource = read("10-command-handling.js");
const payoutSource = read("11-winner-selection-payouts.js");
const initSource = read("05-initialization.js");

function harness({ closing = false, committed = false, owns = true, expired = false, confirm = true } = {}) {
    const data = { host: "Host", endTs: Date.now() + 60000, settlement: committed ? { committed: true } : null };
    const tracker = { maxAcceptedCreatedAtTs: null };
    const messages = [];
    let ended = 0;
    const context = vm.createContext({
        giveawayData: data, window: { __activeTracker: tracker, confirm: () => confirm },
        normalizeUserKey: value => String(value || "").trim().toLowerCase(),
        sanitizeNick: String, isAdmin: role => role === "staff",
        makeStaffAttributedReply: () => text => messages.push(text),
        isGiveawaySettling: () => closing || data.__closingIntent === true,
        getGiveawayRemainingMs: () => expired ? 0 : 60000,
        canMutateActiveGiveaway: () => owns,
        optionalFiniteNumber: value => value == null ? null : Number(value),
        logEvent() {},
        endGiveaway() { ended++; assert.equal(data.__closingIntent, true); assert.ok(data.cancellationIntent); }
    });
    const start = commandSource.indexOf("function requestGiveawayCancellation(ctx)");
    const end = commandSource.indexOf("function isHostOrAdmin", start);
    assert.ok(start >= 0 && end > start);
    vm.runInContext(commandSource.slice(start, end), context);
    const cancel = (author, args = [], fancyName = "", source = "chat") =>
        context.requestGiveawayCancellation({ author, args, fancyName, giveawayData: data, source });
    return { data, tracker, messages, cancel, ended: () => ended };
}

test("host can cancel, freezes sponsor cutoff, and cannot cancel twice", () => {
    const h = harness();
    h.cancel("HOST");
    assert.equal(h.ended(), 1);
    assert.equal(h.data.cancellationIntent.staff, false);
    assert.equal(h.tracker.maxAcceptedCreatedAtTs, h.data.cancellationIntent.cutoffTs);
    h.cancel("HOST");
    assert.equal(h.ended(), 1);
});

test("staff must target the exact host; ordinary users cannot cancel", () => {
    const h = harness();
    h.cancel("Visitor", ["Host"]);
    h.cancel("Admin", [], "staff");
    h.cancel("Admin", ["Other"], "staff");
    h.cancel("Admin", ["Host", "extra"], "staff");
    assert.equal(h.ended(), 0);
    h.cancel("Admin", ["HOST"], "staff");
    assert.equal(h.ended(), 1);
    assert.equal(h.data.cancellationIntent.requestedBy, "Admin");
    assert.equal(h.data.cancellationIntent.staff, true);
});

test("closing, committed, expired, unowned and declined panel actions do not latch cancellation", () => {
    for (const opts of [{ closing: true }, { committed: true }, { owns: false }, { expired: true }, { confirm: false }]) {
        const h = harness(opts);
        h.cancel("Host", [], "", opts.confirm === false ? "panel" : "chat");
        assert.equal(h.ended(), 0);
        assert.equal(h.data.cancellationIntent, undefined);
    }
});

test("cancellation plan is refund-only even with entrants and configured Pool", () => {
    const start = payoutSource.indexOf("const buildSettlementFinancialPlan =");
    const end = payoutSource.indexOf("const applySettlementFinancialPlan =", start);
    assert.ok(start >= 0 && end > start);
    const cancellation = { requestedBy: "Admin", staff: true, cutoffTs: 123 };
    const ctx = vm.createContext({
        cancellation, giveawayData: { host: "Host", amount: 1500, donationPercent: 50, winnersNum: 2, sponsorContribs: { Alice: 500 } },
        numberEntries: new Map([["Player", 42]]), riggedMode: false,
        sumSponsorContribs: () => 500, normalizeDonationPercent: Number,
        getNonHostSponsorContributions: () => [{ name: "Alice", amount: 500 }]
    });
    const plan = vm.runInContext(payoutSource.slice(start, end) + "\n buildSettlementFinancialPlan();", ctx);
    assert.equal(plan.mode, "cancelled-refund");
    assert.equal(plan.donationPercent, 0);
    assert.equal(plan.hostFundedTotal, 1000);
    assert.equal(plan.entrantsTotal, 1);
    assert.equal(plan.refunds[0].amount, 500);
    assert.equal(plan.winners, undefined);
    assert.equal(plan.cancellation.cutoffTs, 123);
});

test("durable cancellation bypasses draw and Pool, reuses sponsor refund and verification paths", () => {
    assert.match(initSource, /cancellationIntent: giveawayData\.cancellationIntent/);
    assert.match(initSource, /optionalFiniteNumber\(giveawayData\?\.cancellationIntent\?\.cutoffTs\)/);
    assert.match(payoutSource, /const committedWinningNumber = !cancellation && numberEntries\.size > 0/);
    assert.match(payoutSource, /if \(cancellation && \(!cancelledSettlement \|\|\s*!snapshotGiveaway\(\{ force: true, verifyWrite: true \}\)/);
    assert.match(payoutSource, /settlementPlan\.mode === "no-entries-refund" \|\| cancelledSettlement/);
    assert.match(payoutSource, /if \(cancelledSettlement \|\| numberEntries\.size === 0\)/);
    assert.match(payoutSource, /if \(!cancelledSettlement && noEntryPoolPct > 0\)/);
    const verify = payoutSource.indexOf("if (!refundsVerified)");
    const complete = payoutSource.indexOf('"cancellation-complete"', verify);
    assert.ok(verify >= 0 && complete > verify);
    assert.match(payoutSource, /if \(!cancelledSettlement && !giveawayData\.settlement\?\.statsRecorded\)/);
});


test("cancellation messages distinguish pending requests, financial breakdown and confirmed completion", () => {
    assert.match(payoutSource, /Staff action by .*Cancellation requested for/);
    assert.match(payoutSource, /Cancellation requested.*by host/);
    assert.match(payoutSource, /Checking sponsor contributions/);
    assert.match(payoutSource, /Cancellation breakdown/);
    assert.match(payoutSource, /No prizes or BON Pool contribution/);
    assert.match(payoutSource, /if \(!cancelledSettlement && finalSponsoredTotal > 0\)/);
    assert.match(payoutSource, /All sponsor refunds confirmed:/);
    assert.match(payoutSource, /No sponsor refunds required/);
    assert.match(payoutSource, /Sponsor refunds simulated; no BON moved/);
});
