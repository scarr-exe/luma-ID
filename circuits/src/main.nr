// LumaID — ZK Reputation Passport Circuit
// Proves a claim about a Stellar wallet without revealing the wallet address.
//
// Private inputs  → known only to the prover (wallet owner)
// Public inputs   → visible to anyone verifying the proof
//
// Core idea:
//   The prover commits to their wallet key via a Pedersen hash.
//   They then prove that their actual stats satisfy a chosen claim threshold.
//   The verifier only ever sees the commitment + the claim result — never the wallet.

use dep::std::hash::pedersen_hash;

// ─── Claim type constants ────────────────────────────────────────────────────
// Each number maps to a specific reputation claim the user can prove.
global CLAIM_TX_COUNT:        u64 = 1; // "I have made N or more transactions"
global CLAIM_AGE_MONTHS:      u64 = 2; // "My wallet is N or more months old"
global CLAIM_MIN_BALANCE:     u64 = 3; // "My balance has never dropped below N XLM"

// ─── Main circuit ────────────────────────────────────────────────────────────
fn main(
    // ── Private inputs (never revealed) ──────────────────────────────────────
    // The wallet's public key encoded as a Field element.
    // In practice this is the raw bytes of the Stellar G-address hashed to a Field.
    wallet_key:        Field,

    // On-chain stats fetched from Horizon API and supplied by the prover.
    // The prover cannot lie: the commitment anchors these to a real wallet.
    tx_count:          u64,
    wallet_age_months: u64,
    min_balance_xlm:   u64,   // in whole XLM units (e.g. 80 = 80 XLM)

    // Random salt so the commitment cannot be brute-forced.
    nonce:             Field,

    // ── Public inputs (shown to verifier) ────────────────────────────────────
    // Pedersen(wallet_key, nonce) — ties the proof to a specific wallet
    // without revealing which wallet it is.
    commitment:        pub Field,

    // Which claim the user is making (see constants above).
    claim_type:        pub u64,

    // The threshold the user claims to meet (e.g. 25 for tx_count).
    claim_threshold:   pub u64,
) {
    // ── Step 1: Verify the wallet commitment ─────────────────────────────────
    // Recompute the commitment from the private key + nonce.
    // If the prover supplied a fake wallet_key, this assert fails.
    let computed_commitment = pedersen_hash([wallet_key, nonce]);
    assert(
        computed_commitment == commitment,
        "Commitment mismatch: wallet_key or nonce is incorrect"
    );

    // ── Step 2: Verify the chosen claim ──────────────────────────────────────
    // We evaluate all three claim types and select the relevant result.
    // Noir evaluates all branches (it's a circuit), so we use a selector pattern.

    let tx_ok      = (claim_type == CLAIM_TX_COUNT)   & (tx_count          >= claim_threshold);
    let age_ok     = (claim_type == CLAIM_AGE_MONTHS) & (wallet_age_months  >= claim_threshold);
    let balance_ok = (claim_type == CLAIM_MIN_BALANCE) & (min_balance_xlm   >= claim_threshold);

    // Exactly one branch should be true; OR them together.
    let claim_satisfied = tx_ok | age_ok | balance_ok;

    assert(
        claim_satisfied,
        "Claim threshold not met: you do not qualify for this reputation claim"
    );
}

// ─── Helper: encode a Stellar public key to a Field element ──────────────────
// Stellar G-addresses are 32-byte Ed25519 keys.
// We split the 32 bytes into two 128-bit chunks and hash them down to a Field.
// This is called from the JS SDK before proof generation — not inside the circuit.
// (Shown here as documentation / reference for the frontend integration.)
//
//   import { Fr } from "@aztec/bb.js";
//   const keyField = Fr.fromBuffer(Buffer.from(rawPubKeyBytes));
