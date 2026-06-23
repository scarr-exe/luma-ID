//! LumaID — On-Chain Passport Registry
//!
//! This contract is an immutable attestation registry for ZK reputation proofs.
//!
//! Architecture note:
//!   ZK proof verification happens client-side in the browser via Noir + bb.js.
//!   This contract stores the proof's public inputs + a hash of the proof bytes,
//!   creating a permanent, tamper-proof on-chain record anyone can look up.
//!   Independent verification: download the proof → run `nargo verify` locally.
//!
//! Functions:
//!   register_passport  → store a verified passport, returns a passport_id
//!   get_passport       → fetch a passport by id
//!   has_passport       → check if a commitment holds a valid passport for a claim

#![no_std]

use soroban_sdk::{
    contract, contractimpl, contracttype,
    Address, BytesN, Env, Symbol,
    symbol_short, log,
};

// ─── Storage keys ────────────────────────────────────────────────────────────

const PASSPORT: Symbol = symbol_short!("PASSPORT");
const COUNTER:  Symbol = symbol_short!("COUNTER");

// ─── Claim type constants (mirrors the Noir circuit) ─────────────────────────

pub const CLAIM_TX_COUNT:   u64 = 1;
pub const CLAIM_AGE_MONTHS: u64 = 2;
pub const CLAIM_MIN_BALANCE: u64 = 3;

// ─── Data types ──────────────────────────────────────────────────────────────

/// A verified reputation passport stored on-chain.
#[contracttype]
#[derive(Clone, Debug)]
pub struct PassportEntry {
    /// Pedersen(wallet_key, nonce) — ties proof to a wallet without revealing it
    pub commitment:      BytesN<32>,

    /// Which claim was proven (1=tx_count, 2=age_months, 3=min_balance)
    pub claim_type:      u64,

    /// The threshold that was proven (e.g. 25 for "25+ transactions")
    pub claim_threshold: u64,

    /// Keccak256 hash of the raw proof bytes — for independent re-verification
    pub proof_hash:      BytesN<32>,

    /// Stellar ledger timestamp when this passport was registered
    pub timestamp:       u64,

    /// The address that submitted this passport (the wallet owner)
    pub issuer:          Address,
}

/// Unique identifier for a passport (sequential u64 encoded as bytes)
#[contracttype]
pub enum StorageKey {
    Passport(u64),
    CommitmentIndex(BytesN<32>, u64, u64), // commitment + claim_type + threshold
}

// ─── Contract ────────────────────────────────────────────────────────────────

#[contract]
pub struct LumaIDContract;

#[contractimpl]
impl LumaIDContract {

    /// Register a new verified passport on-chain.
    ///
    /// Called by the frontend after the ZK proof has been verified client-side.
    /// The caller must sign the transaction, proving they control the submitting wallet.
    ///
    /// Returns the passport_id (a u64) that becomes part of the shareable link.
    pub fn register_passport(
        env:            Env,
        caller:         Address,
        commitment:     BytesN<32>,
        claim_type:     u64,
        claim_threshold: u64,
        proof_hash:     BytesN<32>,
    ) -> u64 {
        // Require the caller to sign the transaction
        caller.require_auth();

        // Validate claim_type
        if claim_type != CLAIM_TX_COUNT
            && claim_type != CLAIM_AGE_MONTHS
            && claim_type != CLAIM_MIN_BALANCE
        {
            panic!("Invalid claim_type: must be 1, 2, or 3");
        }

        // Check this commitment hasn't already proven this exact claim
        let index_key = StorageKey::CommitmentIndex(
            commitment.clone(),
            claim_type,
            claim_threshold,
        );
        if env.storage().persistent().has(&index_key) {
            panic!("This claim has already been registered for this commitment");
        }

        // Get next passport ID
        let passport_id: u64 = env
            .storage()
            .instance()
            .get(&COUNTER)
            .unwrap_or(0u64)
            + 1;

        // Build the passport entry
        let entry = PassportEntry {
            commitment:      commitment.clone(),
            claim_type,
            claim_threshold,
            proof_hash,
            timestamp:       env.ledger().timestamp(),
            issuer:          caller,
        };

        // Persist passport by ID
        env.storage()
            .persistent()
            .set(&StorageKey::Passport(passport_id), &entry);

        // Index commitment → passport_id so we can look up by commitment later
        env.storage()
            .persistent()
            .set(&index_key, &passport_id);

        // Increment counter
        env.storage()
            .instance()
            .set(&COUNTER, &passport_id);

        log!(&env, "LumaID: passport {} registered", passport_id);

        passport_id
    }

    /// Fetch a passport entry by its ID.
    ///
    /// Returns the full PassportEntry. The shareable link hits this function.
    pub fn get_passport(env: Env, passport_id: u64) -> Option<PassportEntry> {
        env.storage()
            .persistent()
            .get(&StorageKey::Passport(passport_id))
    }

    /// Check if a commitment has a valid passport for a specific claim.
    ///
    /// Useful for gating: "does this anonymous user have a reputation proof?"
    /// Returns the passport_id if found, or 0 if not.
    pub fn has_passport(
        env:             Env,
        commitment:      BytesN<32>,
        claim_type:      u64,
        claim_threshold: u64,
    ) -> u64 {
        let index_key = StorageKey::CommitmentIndex(
            commitment,
            claim_type,
            claim_threshold,
        );
        env.storage()
            .persistent()
            .get(&index_key)
            .unwrap_or(0u64)
    }

    /// Return the total number of passports registered.
    pub fn total_passports(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&COUNTER)
            .unwrap_or(0u64)
    }
}

// ─── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::{testutils::{Address as _, Ledger}, Env, Address, BytesN};

    fn dummy_bytes(env: &Env, val: u8) -> BytesN<32> {
        BytesN::from_array(env, &[val; 32])
    }

    #[test]
    fn test_register_and_get_passport() {
        let env = Env::default();
        env.mock_all_auths();

        let contract_id = env.register_contract(None, LumaIDContract);
        let client = LumaIDContractClient::new(&env, &contract_id);

        let caller      = Address::generate(&env);
        let commitment  = dummy_bytes(&env, 1);
        let proof_hash  = dummy_bytes(&env, 2);

        // Register a passport for "25+ transactions"
        let passport_id = client.register_passport(
            &caller,
            &commitment,
            &CLAIM_TX_COUNT,
            &25u64,
            &proof_hash,
        );

        assert_eq!(passport_id, 1);

        // Fetch it back
        let entry = client.get_passport(&passport_id).unwrap();
        assert_eq!(entry.claim_type, CLAIM_TX_COUNT);
        assert_eq!(entry.claim_threshold, 25);
        assert_eq!(entry.commitment, commitment);
    }

    #[test]
    fn test_has_passport() {
        let env = Env::default();
        env.mock_all_auths();

        let contract_id = env.register_contract(None, LumaIDContract);
        let client = LumaIDContractClient::new(&env, &contract_id);

        let caller     = Address::generate(&env);
        let commitment = dummy_bytes(&env, 3);
        let proof_hash = dummy_bytes(&env, 4);

        // Before registration — should return 0
        let before = client.has_passport(&commitment, &CLAIM_AGE_MONTHS, &2u64);
        assert_eq!(before, 0);

        // Register
        client.register_passport(&caller, &commitment, &CLAIM_AGE_MONTHS, &2u64, &proof_hash);

        // After registration — should return passport_id
        let after = client.has_passport(&commitment, &CLAIM_AGE_MONTHS, &2u64);
        assert_eq!(after, 1);
    }

    #[test]
    #[should_panic(expected = "This claim has already been registered")]
    fn test_no_duplicate_passports() {
        let env = Env::default();
        env.mock_all_auths();

        let contract_id = env.register_contract(None, LumaIDContract);
        let client = LumaIDContractClient::new(&env, &contract_id);

        let caller     = Address::generate(&env);
        let commitment = dummy_bytes(&env, 5);
        let proof_hash = dummy_bytes(&env, 6);

        client.register_passport(&caller, &commitment, &CLAIM_TX_COUNT, &25u64, &proof_hash);
        // Second call with same commitment + claim should panic
        client.register_passport(&caller, &commitment, &CLAIM_TX_COUNT, &25u64, &proof_hash);
    }
}
