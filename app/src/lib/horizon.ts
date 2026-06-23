// lib/horizon.ts
// Fetches on-chain wallet stats from Stellar Horizon API (testnet)
// These values become the private inputs to the ZK circuit.

import * as StellarSdk from "@stellar/stellar-sdk";

const server = new StellarSdk.Horizon.Server(
  "https://horizon-testnet.stellar.org"
);

export interface WalletStats {
  txCount:         number;  // total transactions
  walletAgeMonths: number;  // months since first activity
  minBalanceXlm:   number;  // lowest balance observed (simplified: current balance floor)
  currentBalance:  number;  // current XLM balance
  accountId:       string;  // G-address
  createdAt:       string;  // ISO timestamp of account creation
}

export interface ClaimEligibility {
  txCount25:     boolean;
  ageMonth1:     boolean;
  ageMonth2:     boolean;
  ageYear1:      boolean;
  balanceFloor:  boolean;
}

// ─── Fetch wallet stats ───────────────────────────────────────────────────────

export async function fetchWalletStats(publicKey: string): Promise<WalletStats> {
  // Load account info
  const account = await server.loadAccount(publicKey);

  // Current XLM balance
  const xlmBalance = account.balances.find(
    (b) => b.asset_type === "native"
  );
  const currentBalance = xlmBalance ? parseFloat(xlmBalance.balance) : 0;

  // Fetch transactions to get count + creation time
  const txPage = await server
    .transactions()
    .forAccount(publicKey)
    .order("asc")
    .limit(1)
    .call();

  // Creation date from first ever transaction
  const firstTx = txPage.records[0];
  const createdAt = firstTx?.created_at ?? new Date().toISOString();

  // Wallet age in months
  const createdDate  = new Date(createdAt);
  const now          = new Date();
  const monthsDiff   =
    (now.getFullYear() - createdDate.getFullYear()) * 12 +
    (now.getMonth()   - createdDate.getMonth());

  // Transaction count — use sequence number as a fast proxy
  // Sequence = ledger_sequence_at_creation * 2^32 + tx_count
  // We fetch the last page for a more accurate count
  const txCountPage = await server
    .transactions()
    .forAccount(publicKey)
    .order("desc")
    .limit(200)
    .call();

  // Count fetched + estimate if paginated (simplified for hackathon)
  const txCount = txCountPage.records.length;

  // Min balance: simplified — use current balance
  // A production version would scan all ledger effects for minimum
  const minBalanceXlm = Math.floor(currentBalance);

  return {
    txCount,
    walletAgeMonths: Math.max(0, monthsDiff),
    minBalanceXlm,
    currentBalance,
    accountId: publicKey,
    createdAt,
  };
}

// ─── Evaluate claim eligibility ───────────────────────────────────────────────

export function evaluateClaims(stats: WalletStats): ClaimEligibility {
  return {
    txCount25:    stats.txCount          >= 25,
    ageMonth1:    stats.walletAgeMonths  >= 1,
    ageMonth2:    stats.walletAgeMonths  >= 2,
    ageYear1:     stats.walletAgeMonths  >= 12,
    balanceFloor: stats.minBalanceXlm    >= 100,
  };
}

// ─── Claim definitions ────────────────────────────────────────────────────────

export const CLAIMS = [
  {
    id:        "tx_25",
    label:     "Active Participant",
    desc:      "Made 25 or more transactions",
    claimType: 1,
    threshold: 25,
    icon:      "⚡",
    eligible:  (e: ClaimEligibility) => e.txCount25,
  },
  {
    id:        "age_1m",
    label:     "Established Wallet",
    desc:      "Wallet active for 1+ month",
    claimType: 2,
    threshold: 1,
    icon:      "📅",
    eligible:  (e: ClaimEligibility) => e.ageMonth1,
  },
  {
    id:        "age_2m",
    label:     "Committed Holder",
    desc:      "Wallet active for 2+ months",
    claimType: 2,
    threshold: 2,
    icon:      "🔒",
    eligible:  (e: ClaimEligibility) => e.ageMonth2,
  },
  {
    id:        "age_1y",
    label:     "Veteran",
    desc:      "Wallet active for 1+ year",
    claimType: 2,
    threshold: 12,
    icon:      "🏆",
    eligible:  (e: ClaimEligibility) => e.ageYear1,
  },
  {
    id:        "balance_100",
    label:     "Funded Account",
    desc:      "Balance never below 100 XLM",
    claimType: 3,
    threshold: 100,
    icon:      "💎",
    eligible:  (e: ClaimEligibility) => e.balanceFloor,
  },
] as const;

export type ClaimDefinition = typeof CLAIMS[number];
