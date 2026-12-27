export interface BridgeMintEvent {
  sourceDepositId: string;
  recipient: string;
  nativeNanoAmount: bigint;
  wrappedAmount: bigint;
}

export interface BridgeBurnEvent {
  burnNonce: bigint;
  sender: string;
  onxRecipient: string;
  nativeNanoAmount: bigint;
  wrappedAmount: bigint;
}

export interface WrappedOnxcConfig {
  admin: string;
  bridge: string;
  pauser: string;
  maxMintPerTxNative: bigint;
  maxMintPerEpochNative: bigint;
  epochDurationSeconds: number;
}

/**
 * TypeScript reference mirror of WrappedONXC.sol (18-decimal wONXC backed 1:1 by
 * 9-decimal native ONXC escrow on ONX Chain; 1 nano-ONXC = 1_000_000_000 wrapped units).
 */
export class WrappedOnxc {
  public readonly name = 'Wrapped ONXC';
  public readonly symbol = 'wONXC';
  public readonly decimals = 18;
  public readonly nativeDecimals = 9;
  public static readonly DECIMAL_SCALE = 1_000_000_000n;
  public static readonly MAX_NATIVE_SUPPLY_NANO = 100_000_000n * 1_000_000_000n;
  public static readonly MAX_WRAPPED_SUPPLY =
    WrappedOnxc.MAX_NATIVE_SUPPLY_NANO * WrappedOnxc.DECIMAL_SCALE;

  public admin: string;
  public pendingAdmin: string | null = null;
  public bridge: string;
  public pauser: string;
  public paused = false;

  public maxMintPerTxNative: bigint;
  public maxMintPerEpochNative: bigint;
  public epochDurationSeconds: number;
  public currentEpochStart: number;
  public currentEpochMintedNative = 0n;

  private _totalSupply = 0n;
  public totalMintedNativeNano = 0n;
  public totalBurnedNativeNano = 0n;
  public burnNonce = 0n;

  private balances = new Map<string, bigint>();
  private allowances = new Map<string, Map<string, bigint>>();
  private processedDeposits = new Set<string>();
  public readonly mintEvents: BridgeMintEvent[] = [];
  public readonly burnEvents: BridgeBurnEvent[] = [];

  constructor(cfg: WrappedOnxcConfig, nowSeconds: number = Math.floor(Date.now() / 1000)) {
    const admin = cfg.admin.toLowerCase();
    const bridge = cfg.bridge.toLowerCase();
    const pauser = cfg.pauser.toLowerCase();
    if (!admin || !bridge || !pauser) throw new Error('wONXC: zero role address');
    if (admin === bridge) throw new Error('wONXC: admin and bridge must be separated');
    if (cfg.maxMintPerTxNative <= 0n || cfg.maxMintPerEpochNative < cfg.maxMintPerTxNative) {
      throw new Error('wONXC: invalid mint limits');
    }
    if (cfg.epochDurationSeconds < 60) throw new Error('wONXC: epoch duration too short');

    this.admin = admin;
    this.bridge = bridge;
    this.pauser = pauser;
    this.maxMintPerTxNative = cfg.maxMintPerTxNative;
    this.maxMintPerEpochNative = cfg.maxMintPerEpochNative;
    this.epochDurationSeconds = cfg.epochDurationSeconds;
    this.currentEpochStart = nowSeconds;
  }

  public totalSupply(): bigint {
    return this._totalSupply;
  }

  public outstandingNativeLiabilitiesNano(): bigint {
    return this._totalSupply / WrappedOnxc.DECIMAL_SCALE;
  }

  public balanceOf(account: string): bigint {
    return this.balances.get(account.toLowerCase()) ?? 0n;
  }

  public isDepositProcessed(sourceDepositId: string): boolean {
    return this.processedDeposits.has(sourceDepositId.toLowerCase());
  }

  public mintFromNative(params: {
    caller: string;
    sourceDepositId: string;
    recipient: string;
    nativeNanoAmount: bigint;
    nowSeconds?: number;
  }): bigint {
    if (params.caller.toLowerCase() !== this.bridge) {
      throw new Error('wONXC: caller is not bridge');
    }
    if (this.paused) throw new Error('wONXC: paused');

    const depositKey = params.sourceDepositId.trim().toLowerCase();
    if (!depositKey || /^0x0+$/.test(depositKey)) {
      throw new Error('wONXC: zero deposit id');
    }
    if (this.processedDeposits.has(depositKey)) {
      throw new Error('wONXC: deposit already minted');
    }
    const recipient = params.recipient.trim().toLowerCase();
    if (!recipient || /^0x0+$/.test(recipient)) {
      throw new Error('wONXC: zero recipient');
    }
    if (params.nativeNanoAmount <= 0n) {
      throw new Error('wONXC: zero native amount');
    }
    if (params.nativeNanoAmount > this.maxMintPerTxNative) {
      throw new Error('wONXC: exceeds per-tx mint cap');
    }

    const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (now >= this.currentEpochStart + this.epochDurationSeconds) {
      this.currentEpochStart = now;
      this.currentEpochMintedNative = 0n;
    }
    if (this.currentEpochMintedNative + params.nativeNanoAmount > this.maxMintPerEpochNative) {
      throw new Error('wONXC: exceeds epoch mint cap');
    }

    const wrappedAmount = params.nativeNanoAmount * WrappedOnxc.DECIMAL_SCALE;
    if (this._totalSupply + wrappedAmount > WrappedOnxc.MAX_WRAPPED_SUPPLY) {
      throw new Error('wONXC: exceeds 100M ONXC hard cap');
    }

    this.processedDeposits.add(depositKey);
    this.currentEpochMintedNative += params.nativeNanoAmount;
    this.totalMintedNativeNano += params.nativeNanoAmount;
    this._totalSupply += wrappedAmount;
    this.balances.set(recipient, this.balanceOf(recipient) + wrappedAmount);

    this.mintEvents.push({
      sourceDepositId: depositKey,
      recipient,
      nativeNanoAmount: params.nativeNanoAmount,
      wrappedAmount,
    });
    return wrappedAmount;
  }

  public burnToNative(params: {
    sender: string;
    wrappedAmount: bigint;
    onxRecipient: string;
  }): { nativeNanoAmount: bigint; burnNonce: bigint } {
    if (this.paused) throw new Error('wONXC: paused');
    const sender = params.sender.trim().toLowerCase();
    const onxRecipient = params.onxRecipient.trim().toLowerCase();
    if (!onxRecipient || !/^(0x)?[0-9a-f]{64}$/.test(onxRecipient) || /^(0x)?0{64}$/.test(onxRecipient)) {
      throw new Error('wONXC: invalid 32-byte ONX recipient');
    }
    if (params.wrappedAmount <= 0n) throw new Error('wONXC: zero burn amount');
    if (params.wrappedAmount % WrappedOnxc.DECIMAL_SCALE !== 0n) {
      throw new Error('wONXC: fractional dust below 1 nano-ONXC rejected');
    }
    const bal = this.balanceOf(sender);
    if (bal < params.wrappedAmount) throw new Error('wONXC: insufficient balance');

    const nativeNanoAmount = params.wrappedAmount / WrappedOnxc.DECIMAL_SCALE;
    this.burnNonce += 1n;
    this.balances.set(sender, bal - params.wrappedAmount);
    this._totalSupply -= params.wrappedAmount;
    this.totalBurnedNativeNano += nativeNanoAmount;

    this.burnEvents.push({
      burnNonce: this.burnNonce,
      sender,
      onxRecipient,
      nativeNanoAmount,
      wrappedAmount: params.wrappedAmount,
    });
    return { nativeNanoAmount, burnNonce: this.burnNonce };
  }

  public transfer(from: string, to: string, amount: bigint): boolean {
    if (this.paused) throw new Error('wONXC: paused');
    if (amount <= 0n) throw new Error('wONXC: transfer amount must be > 0');
    const f = from.toLowerCase();
    const t = to.toLowerCase();
    if (!t || /^0x0+$/.test(t)) throw new Error('wONXC: zero recipient');
    const senderBal = this.balanceOf(f);
    if (senderBal < amount) throw new Error('wONXC: insufficient balance');
    this.balances.set(f, senderBal - amount);
    this.balances.set(t, this.balanceOf(t) + amount);
    return true;
  }

  public approve(owner: string, spender: string, amount: bigint): boolean {
    if (this.paused) throw new Error('wONXC: paused');
    const o = owner.toLowerCase();
    const s = spender.toLowerCase();
    let m = this.allowances.get(o);
    if (!m) {
      m = new Map<string, bigint>();
      this.allowances.set(o, m);
    }
    m.set(s, amount);
    return true;
  }

  public pause(caller: string): void {
    const c = caller.toLowerCase();
    if (c !== this.pauser && c !== this.admin) throw new Error('wONXC: unauthorized pauser');
    this.paused = true;
  }

  public unpause(caller: string): void {
    if (caller.toLowerCase() !== this.admin) throw new Error('wONXC: caller is not admin');
    this.paused = false;
  }
}
