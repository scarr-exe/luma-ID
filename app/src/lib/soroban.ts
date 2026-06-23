// lib/soroban.ts
// Interacts with the LumaID Soroban contract on Stellar Testnet

import * as StellarSdk from "@stellar/stellar-sdk";

// ─── Config ───────────────────────────────────────────────────────────────────
// Replace CONTRACT_ID after deploying: stellar contract deploy --wasm ...

export const CONTRACT_ID  = process.env.NEXT_PUBLIC_CONTRACT_ID ?? "REPLACE_WITH_DEPLOYED_CONTRACT_ID";
export const NETWORK      = "TESTNET";
export const NETWORK_PASS = StellarSdk.Networks.TESTNET;
export const RPC_URL      = "https://soroban-testnet.stellar.org";

const rpc = new StellarSdk.SorobanRpc.Server(RPC_URL);

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PassportEntry {
  passportId:     number;
  claimType:      number;
  claimThreshold: number;
  commitment:     string;
  proofHash:      string;
  timestamp:      number;
  issuer:         string;
}

// ─── Register a passport on-chain ────────────────────────────────────────────

export async function registerPassport(params: {
  callerPublicKey: string;
  commitment:      string;
  claimType:       number;
  claimThreshold:  number;
  proofHex:        string;
  signTransaction: (xdr: string) => Promise<string>;
}): Promise<number> {
  const { callerPublicKey, commitment, claimType, claimThreshold, proofHex, signTransaction } = params;

  // Hash the proof for on-chain storage (keccak-like using SHA-256 here)
  const proofBytes  = Uint8Array.from(Buffer.from(proofHex.slice(2), "hex"));
  const hashBuffer  = await crypto.subtle.digest("SHA-256", proofBytes);
  const proofHashHex = Buffer.from(hashBuffer).toString("hex");

  const account    = await rpc.getAccount(callerPublicKey);
  const sourceAcc  = new StellarSdk.Account(callerPublicKey, account.sequenceNumber());
  const contract   = new StellarSdk.Contract(CONTRACT_ID);

  // Build contract call args
  const commitmentBytes = StellarSdk.xdr.ScVal.scvBytes(
    Buffer.from(commitment.replace("0x", "").padStart(64, "0"), "hex").slice(0, 32)
  );
  const proofHashBytes  = StellarSdk.xdr.ScVal.scvBytes(
    Buffer.from(proofHashHex, "hex").slice(0, 32)
  );

  const tx = new StellarSdk.TransactionBuilder(sourceAcc, {
    fee:        "100000",
    networkPassphrase: NETWORK_PASS,
  })
    .addOperation(
      contract.call(
        "register_passport",
        StellarSdk.xdr.ScVal.scvAddress(
          StellarSdk.xdr.ScAddress.scAddressTypeAccount(
            StellarSdk.xdr.PublicKey.publicKeyTypeEd25519(
              StellarSdk.StrKey.decodeEd25519PublicKey(callerPublicKey)
            )
          )
        ),
        commitmentBytes,
        StellarSdk.xdr.ScVal.scvU64(new StellarSdk.xdr.Uint64(claimType)),
        StellarSdk.xdr.ScVal.scvU64(new StellarSdk.xdr.Uint64(claimThreshold)),
        proofHashBytes,
      )
    )
    .setTimeout(30)
    .build();

  // Simulate first to get fee estimate
  const simResult = await rpc.simulateTransaction(tx);
  if (StellarSdk.SorobanRpc.Api.isSimulationError(simResult)) {
    throw new Error(`Simulation failed: ${simResult.error}`);
  }

  const preparedTx = StellarSdk.SorobanRpc.assembleTransaction(tx, simResult).build();

  // Sign via Freighter
  const signedXdr = await signTransaction(preparedTx.toXDR());
  const signedTx  = StellarSdk.TransactionBuilder.fromXDR(signedXdr, NETWORK_PASS);

  // Submit
  const sendResult = await rpc.sendTransaction(signedTx);
  if (sendResult.status === "ERROR") {
    throw new Error(`Submit failed: ${sendResult.errorResult}`);
  }

  // Poll for confirmation
  let getResult = await rpc.getTransaction(sendResult.hash);
  let attempts  = 0;
  while (
    getResult.status === StellarSdk.SorobanRpc.Api.GetTransactionStatus.NOT_FOUND &&
    attempts < 20
  ) {
    await new Promise((r) => setTimeout(r, 1500));
    getResult = await rpc.getTransaction(sendResult.hash);
    attempts++;
  }

  if (getResult.status !== StellarSdk.SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error("Transaction did not confirm in time");
  }

  // Extract passport_id from return value (u64)
  const returnVal = getResult.returnValue;
  if (!returnVal) throw new Error("No return value from contract");
  
  return Number(returnVal.u64());
}

// ─── Get a passport by ID ─────────────────────────────────────────────────────

export async function getPassport(passportId: number): Promise<PassportEntry | null> {
  const contract = new StellarSdk.Contract(CONTRACT_ID);

  // Use simulateTransaction to call read-only function
  const dummyAccount = new StellarSdk.Account(
    "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN",
    "0"
  );

  const tx = new StellarSdk.TransactionBuilder(dummyAccount, {
    fee:               "100",
    networkPassphrase: NETWORK_PASS,
  })
    .addOperation(
      contract.call(
        "get_passport",
        StellarSdk.xdr.ScVal.scvU64(new StellarSdk.xdr.Uint64(passportId))
      )
    )
    .setTimeout(10)
    .build();

  const simResult = await rpc.simulateTransaction(tx);
  if (StellarSdk.SorobanRpc.Api.isSimulationError(simResult)) return null;

  const val = (simResult as StellarSdk.SorobanRpc.Api.SimulateTransactionSuccessResponse).result?.retval;
  if (!val) return null;

  // Parse the PassportEntry struct from XDR
  const map   = val.map();
  if (!map) return null;

  const get = (key: string) => map.find((e) => e.key.sym() === key)?.val;

  return {
    passportId,
    claimType:      Number(get("claim_type")?.u64()   ?? 0),
    claimThreshold: Number(get("claim_threshold")?.u64() ?? 0),
    commitment:     Buffer.from(get("commitment")?.bytes() ?? []).toString("hex"),
    proofHash:      Buffer.from(get("proof_hash")?.bytes() ?? []).toString("hex"),
    timestamp:      Number(get("timestamp")?.u64() ?? 0),
    issuer:         get("issuer")?.address()?.accountId().ed25519()?.toString() ?? "",
  };
}

// ─── Claim type → label ───────────────────────────────────────────────────────

export function claimLabel(claimType: number, threshold: number): string {
  if (claimType === 1) return `${threshold}+ Transactions`;
  if (claimType === 2) return threshold >= 12
    ? `${Math.floor(threshold / 12)}+ Year${threshold >= 24 ? "s" : ""} Old`
    : `${threshold}+ Month${threshold > 1 ? "s" : ""} Old`;
  if (claimType === 3) return `Balance ≥ ${threshold} XLM`;
  return "Unknown Claim";
}
