// Turns a resting order into one placed before December 2026, when every order also signed a
// durable-nonce payout for the keeper to send once it filled. Some of those are still open in
// production, so the tests check that they keep paying out, and that cancelling one is an
// ordinary transaction.
import { Keypair, NONCE_ACCOUNT_LENGTH, NonceAccount, SystemProgram, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { ataIx, isNativeMint, memoIx, orderEconomics, unwrapSolIx, withdrawIx } from '../../src/venues/manifest/instructions.js';

/** @param dustBaseAtoms also sign a near-full payout, for all but this much */
export async function makeLegacy({ connection, store, ledger, order, owner, keeper, dustBaseAtoms = null }) {
    const nonce = Keypair.generate();
    const rent = await connection.getMinimumBalanceForRentExemption(NONCE_ACCOUNT_LENGTH);
    const setupSig = await sendAndConfirmTransaction(connection, new Transaction().add(memoIx(), ...SystemProgram.createNonceAccount({
        fromPubkey: owner.publicKey, noncePubkey: nonce.publicKey, authorizedPubkey: owner.publicKey, lamports: rent,
    }).instructions), [owner, nonce], { commitment: 'confirmed' });
    ledger?.add({ key: `setup:${setupSig}`, wallet: order.wallet, kind: 'setup', sig: setupSig, moves: [{ mint: NATIVE_MINT.toBase58(), atoms: rent, dir: 'in' }] });
    const { nonce: value } = NonceAccount.fromAccountData((await connection.getAccountInfo(nonce.publicKey, 'confirmed')).data);

    const payout = (baseAtoms) => {
        const { claimAtoms } = orderEconomics({ isBid: order.isBid, baseAtoms, mantissa: order.mantissa, exponent: order.exponent });
        const tx = new Transaction({
            feePayer: keeper.publicKey,
            nonceInfo: { nonce: value, nonceInstruction: SystemProgram.nonceAdvance({ noncePubkey: nonce.publicKey, authorizedPubkey: owner.publicKey }) },
        });
        tx.add(memoIx());
        const native = isNativeMint(order.proceedsMint);
        if (native) tx.add(ataIx({ payer: owner.publicKey, owner: owner.publicKey, mint: NATIVE_MINT, tokenProgram: TOKEN_PROGRAM_ID }));
        tx.add(withdrawIx({ trader: owner.publicKey, market: order.market, mint: order.proceedsMint, tokenProgram: TOKEN_PROGRAM_ID, amountAtoms: claimAtoms }));
        if (native) tx.add(unwrapSolIx({ owner: owner.publicKey }));
        tx.recentBlockhash = value;
        tx.partialSign(owner);
        return { atoms: claimAtoms.toString(), b64: tx.serialize({ requireAllSignatures: false }).toString('base64') };
    };
    const full = payout(BigInt(order.baseAtoms));
    const near = dustBaseAtoms ? payout(BigInt(order.baseAtoms) - BigInt(dustBaseAtoms)) : null;
    store.nonces.set(nonce.publicKey.toBase58(), { wallet: order.wallet, createdAt: Date.now() });
    return store.update(order.id, {
        nonce: nonce.publicKey.toBase58(), claimTx: full.b64, claimAtoms: full.atoms,
        ...(near ? { nearClaimTx: near.b64, nearClaimAtoms: near.atoms, dustBaseAtoms: String(dustBaseAtoms) } : {}),
    });
}

/** Fails if any of these prepared (legacy-format) transactions touches a nonce. */
export function assertNoNonce(prepared) {
    const NONCE_INSTRUCTIONS = new Set([4, 5, 6, 7]); // advance, withdraw, initialize, authorize
    prepared.transactions.forEach((b64, i) => {
        if (prepared.versioned || prepared.versionFlags?.[i]) return;
        for (const ix of Transaction.from(Buffer.from(b64, 'base64')).instructions) {
            if (ix.programId.equals(SystemProgram.programId) && NONCE_INSTRUCTIONS.has(ix.data.readUInt32LE(0))) {
                throw new Error('this transaction uses a durable nonce, which wallets warn about');
            }
        }
    });
}
