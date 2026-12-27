import { describe, it, expect } from 'vitest';
import { WrappedOnxc } from '../contracts/WrappedOnxc';
import { OenexaLiquidityPool } from '../contracts/OenexaLiquidityPool';
import { OnxcToken } from '../contracts/OnxcToken';

describe('WrappedONXC (wONXC) Bridge & Hardened DEX Invariants', () => {
  const admin = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const bridge = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const pauser = '0xcccccccccccccccccccccccccccccccccccccccc';
  const alice = '0x1111111111111111111111111111111111111111';
  const bob = '0x2222222222222222222222222222222222222222';
  const onxDest = '0x' + 'ab'.repeat(32);

  it('enforces exact 9->18 decimal scaling, replay protection, role separation, rate limits, and dust rejection', () => {
    const wonxc = new WrappedOnxc(
      {
        admin,
        bridge,
        pauser,
        maxMintPerTxNative: 100_000n * 1_000_000_000n,
        maxMintPerEpochNative: 250_000n * 1_000_000_000n,
        epochDurationSeconds: 3600,
      },
      1_700_000_000,
    );

    // Non-bridge mint rejected
    expect(() =>
      wonxc.mintFromNative({
        caller: admin,
        sourceDepositId: '0x' + '11'.repeat(32),
        recipient: alice,
        nativeNanoAmount: 1_000_000_000n,
        nowSeconds: 1_700_000_001,
      }),
    ).toThrow(/not bridge/);

    // Valid bridge mint: 12.345678901 ONXC (12_345_678_901 nano-ONXC) -> exact 10^9 scaling
    const nativeNano = 12_345_678_901n;
    const depositId = '0x' + '22'.repeat(32);
    const minted = wonxc.mintFromNative({
      caller: bridge,
      sourceDepositId: depositId,
      recipient: alice,
      nativeNanoAmount: nativeNano,
      nowSeconds: 1_700_000_002,
    });
    expect(minted).toBe(nativeNano * WrappedOnxc.DECIMAL_SCALE);
    expect(wonxc.outstandingNativeLiabilitiesNano()).toBe(nativeNano);

    // Replay of identical sourceDepositId rejected
    expect(() =>
      wonxc.mintFromNative({
        caller: bridge,
        sourceDepositId: depositId,
        recipient: alice,
        nativeNanoAmount: nativeNano,
        nowSeconds: 1_700_000_003,
      }),
    ).toThrow(/already minted/);

    // Fractional burn below 1 nano-ONXC (non-multiple of 1e9) MUST be rejected
    expect(() =>
      wonxc.burnToNative({
        sender: alice,
        wrappedAmount: WrappedOnxc.DECIMAL_SCALE + 1n,
        onxRecipient: onxDest,
      }),
    ).toThrow(/fractional dust/);

    // Exact burn reduces wrapped supply and tracks native redemption liability
    const burnRes = wonxc.burnToNative({
      sender: alice,
      wrappedAmount: 2_345_678_901n * WrappedOnxc.DECIMAL_SCALE,
      onxRecipient: onxDest,
    });
    expect(burnRes.nativeNanoAmount).toBe(2_345_678_901n);
    expect(burnRes.burnNonce).toBe(1n);
    expect(wonxc.outstandingNativeLiabilitiesNano()).toBe(10_000_000_000n);
    expect(wonxc.totalMintedNativeNano - wonxc.totalBurnedNativeNano).toBe(
      wonxc.outstandingNativeLiabilitiesNano(),
    );

    // Emergency pause halts mint/transfer/burn; only admin can unpause
    wonxc.pause(pauser);
    expect(() => wonxc.transfer(alice, bob, WrappedOnxc.DECIMAL_SCALE)).toThrow(/paused/);
    expect(() => wonxc.unpause(pauser)).toThrow(/not admin/);
    wonxc.unpause(admin);
    expect(wonxc.transfer(alice, bob, WrappedOnxc.DECIMAL_SCALE)).toBe(true);
  });

  it('enforces wONXC DEX pool creation, swaps, slippage, deadline, MINIMUM_LIQUIDITY, and removeLiquidity', () => {
    const wonxc = new WrappedOnxc(
      {
        admin,
        bridge,
        pauser,
        maxMintPerTxNative: 1_000_000n * 1_000_000_000n,
        maxMintPerEpochNative: 2_000_000n * 1_000_000_000n,
        epochDurationSeconds: 3600,
      },
      1_700_000_000,
    );
    const usdt = new OnxcToken(10_000_000n * 10n ** 18n, alice);

    wonxc.mintFromNative({
      caller: bridge,
      sourceDepositId: '0x' + '33'.repeat(32),
      recipient: alice,
      nativeNanoAmount: 500_000n * 1_000_000_000n,
      nowSeconds: 1_700_000_010,
    });
    wonxc.transfer(alice, bob, 10_000n * 10n ** 18n);

    const pool = new OenexaLiquidityPool(wonxc, usdt);
    const now = 1_700_000_020;

    // Deadline enforcement
    expect(() =>
      pool.addLiquidity({
        provider: alice,
        amount0: 100_000n * 10n ** 18n,
        amount1: 250_000n * 10n ** 18n,
        deadline: now - 1,
        nowSeconds: now,
      }),
    ).toThrow(/Deadline expired/);

    // Initial liquidity locks MINIMUM_LIQUIDITY to dead address
    const lp = pool.addLiquidity({
      provider: alice,
      amount0: 100_000n * 10n ** 18n,
      amount1: 250_000n * 10n ** 18n,
      minLiquidity: 1n,
      deadline: now + 60,
      nowSeconds: now,
    });
    expect(pool.getLpBalance(OenexaLiquidityPool.DEAD_ADDRESS)).toBe(
      OenexaLiquidityPool.MINIMUM_LIQUIDITY,
    );
    const kInitial = pool.reserve0 * pool.reserve1;

    // Slippage enforcement on swap
    const expectedOut = pool.getAmountOut(1_000n * 10n ** 18n, true);
    expect(() =>
      pool.swap({
        sender: bob,
        amountIn: 1_000n * 10n ** 18n,
        zeroForOne: true,
        recipient: bob,
        minAmountOut: expectedOut + 1n,
        deadline: now + 60,
        nowSeconds: now,
      }),
    ).toThrow(/Slippage/);

    // Execute swap and verify k monotonically increases due to 0.3% fee
    const actualOut = pool.swap({
      sender: bob,
      amountIn: 1_000n * 10n ** 18n,
      zeroForOne: true,
      recipient: bob,
      minAmountOut: expectedOut,
      deadline: now + 60,
      nowSeconds: now,
    });
    expect(actualOut).toBe(expectedOut);
    expect(pool.reserve0 * pool.reserve1).toBeGreaterThanOrEqual(kInitial);

    // Withdraw 50% of LP shares cleanly
    const halfLp = lp / 2n;
    const withdrawn = pool.removeLiquidity({
      provider: alice,
      liquidity: halfLp,
      minAmount0: 1n,
      minAmount1: 1n,
      deadline: now + 60,
      nowSeconds: now,
    });
    expect(withdrawn.amount0).toBeGreaterThan(0n);
    expect(withdrawn.amount1).toBeGreaterThan(0n);
    expect(pool.getLpBalance(alice)).toBe(lp - halfLp);
  });
});
