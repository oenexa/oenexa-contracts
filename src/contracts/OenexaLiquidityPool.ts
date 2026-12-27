export interface TokenLike {
  balanceOf(account: string): bigint;
  transfer(from: string, to: string, amount: bigint): boolean;
}

export class OenexaLiquidityPool {
  public static readonly MINIMUM_LIQUIDITY = 1000n;
  public static readonly DEAD_ADDRESS = '0x000000000000000000000000000000000000dead';
  public static readonly POOL_ADDRESS = '0xpool_address';

  public reserve0: bigint = 0n;
  public reserve1: bigint = 0n;
  public totalLpSupply: bigint = 0n;
  private lpBalances = new Map<string, bigint>();
  private locked = false;

  constructor(
    public readonly token0: TokenLike,
    public readonly token1: TokenLike,
  ) {
    if (token0 === token1) {
      throw new Error('AMM: Identical tokens.');
    }
  }

  private withLock<T>(fn: () => T): T {
    if (this.locked) throw new Error('AMM: Reentrant call.');
    this.locked = true;
    try {
      return fn();
    } finally {
      this.locked = false;
    }
  }

  public addLiquidity(params: {
    provider: string;
    amount0: bigint;
    amount1: bigint;
    minLiquidity?: bigint;
    deadline?: number;
    nowSeconds?: number;
  }): bigint {
    return this.withLock(() => {
      if (params.deadline !== undefined) {
        const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
        if (now > params.deadline) throw new Error('AMM: Deadline expired.');
      }
      if (params.amount0 <= 0n || params.amount1 <= 0n) {
        throw new Error('AMM: Deposit amounts must be > 0.');
      }
      const providerKey = params.provider.toLowerCase();
      this.token0.transfer(params.provider, OenexaLiquidityPool.POOL_ADDRESS, params.amount0);
      this.token1.transfer(params.provider, OenexaLiquidityPool.POOL_ADDRESS, params.amount1);

      let liquidity: bigint;
      if (this.totalLpSupply === 0n) {
        const rootK = this.sqrt(params.amount0 * params.amount1);
        if (rootK <= OenexaLiquidityPool.MINIMUM_LIQUIDITY) {
          throw new Error('AMM: Initial liquidity below MINIMUM_LIQUIDITY.');
        }
        liquidity = rootK - OenexaLiquidityPool.MINIMUM_LIQUIDITY;
        this.lpBalances.set(OenexaLiquidityPool.DEAD_ADDRESS, OenexaLiquidityPool.MINIMUM_LIQUIDITY);
        this.totalLpSupply += OenexaLiquidityPool.MINIMUM_LIQUIDITY;
      } else {
        const l0 = (params.amount0 * this.totalLpSupply) / this.reserve0;
        const l1 = (params.amount1 * this.totalLpSupply) / this.reserve1;
        liquidity = l0 < l1 ? l0 : l1;
      }

      if (liquidity <= 0n) throw new Error('AMM: Insufficient liquidity minted.');
      if (params.minLiquidity !== undefined && liquidity < params.minLiquidity) {
        throw new Error('AMM: Slippage limit exceeded on addLiquidity.');
      }

      const currentBal = this.lpBalances.get(providerKey) || 0n;
      this.lpBalances.set(providerKey, currentBal + liquidity);
      this.totalLpSupply += liquidity;

      this.reserve0 += params.amount0;
      this.reserve1 += params.amount1;

      return liquidity;
    });
  }

  public removeLiquidity(params: {
    provider: string;
    liquidity: bigint;
    minAmount0?: bigint;
    minAmount1?: bigint;
    recipient?: string;
    deadline?: number;
    nowSeconds?: number;
  }): { amount0: bigint; amount1: bigint } {
    return this.withLock(() => {
      if (params.deadline !== undefined) {
        const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
        if (now > params.deadline) throw new Error('AMM: Deadline expired.');
      }
      if (params.liquidity <= 0n) throw new Error('AMM: Zero liquidity.');
      const providerKey = params.provider.toLowerCase();
      const recipient = (params.recipient ?? params.provider).toLowerCase();
      if (!recipient || /^0x0+$/.test(recipient)) throw new Error('AMM: Zero recipient.');

      const bal = this.lpBalances.get(providerKey) || 0n;
      if (bal < params.liquidity) throw new Error('AMM: Insufficient LP balance.');
      if (this.totalLpSupply === 0n) throw new Error('AMM: Empty pool.');

      const amount0 = (params.liquidity * this.reserve0) / this.totalLpSupply;
      const amount1 = (params.liquidity * this.reserve1) / this.totalLpSupply;
      if (amount0 <= 0n || amount1 <= 0n) throw new Error('AMM: Insufficient liquidity burned.');
      if (
        (params.minAmount0 !== undefined && amount0 < params.minAmount0) ||
        (params.minAmount1 !== undefined && amount1 < params.minAmount1)
      ) {
        throw new Error('AMM: Slippage limit exceeded on removeLiquidity.');
      }

      this.lpBalances.set(providerKey, bal - params.liquidity);
      this.totalLpSupply -= params.liquidity;
      this.reserve0 -= amount0;
      this.reserve1 -= amount1;

      this.token0.transfer(OenexaLiquidityPool.POOL_ADDRESS, recipient, amount0);
      this.token1.transfer(OenexaLiquidityPool.POOL_ADDRESS, recipient, amount1);

      return { amount0, amount1 };
    });
  }

  public getAmountOut(amountIn: bigint, zeroForOne: boolean): bigint {
    if (amountIn <= 0n) throw new Error('AMM: Insufficient input amount.');
    const resIn = zeroForOne ? this.reserve0 : this.reserve1;
    const resOut = zeroForOne ? this.reserve1 : this.reserve0;
    if (resIn <= 0n || resOut <= 0n) throw new Error('AMM: Insufficient liquidity.');
    const amountInWithFee = amountIn * 997n;
    return (amountInWithFee * resOut) / (resIn * 1000n + amountInWithFee);
  }

  public swap(params: {
    sender: string;
    amountIn: bigint;
    zeroForOne: boolean;
    recipient: string;
    minAmountOut?: bigint;
    deadline?: number;
    nowSeconds?: number;
  }): bigint {
    return this.withLock(() => {
      if (params.deadline !== undefined) {
        const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
        if (now > params.deadline) throw new Error('AMM: Deadline expired.');
      }
      if (params.amountIn <= 0n) throw new Error('Insufficient input amount.');
      if (!params.recipient || /^0x0+$/.test(params.recipient.toLowerCase())) {
        throw new Error('AMM: Invalid recipient.');
      }

      const tokenIn = params.zeroForOne ? this.token0 : this.token1;
      const tokenOut = params.zeroForOne ? this.token1 : this.token0;
      const resIn = params.zeroForOne ? this.reserve0 : this.reserve1;
      const resOut = params.zeroForOne ? this.reserve1 : this.reserve0;
      if (resIn <= 0n || resOut <= 0n) throw new Error('AMM: Insufficient liquidity.');

      const kBefore = this.reserve0 * this.reserve1;
      tokenIn.transfer(params.sender, OenexaLiquidityPool.POOL_ADDRESS, params.amountIn);

      // 0.3% protocol fee (997/1000)
      const amountInWithFee = params.amountIn * 997n;
      const numerator = amountInWithFee * resOut;
      const denominator = resIn * 1000n + amountInWithFee;
      const amountOut = numerator / denominator;

      if (amountOut <= 0n || amountOut >= resOut) {
        throw new Error('Invalid output amount.');
      }
      if (params.minAmountOut !== undefined && amountOut < params.minAmountOut) {
        throw new Error('AMM: Slippage limit exceeded on swap.');
      }

      tokenOut.transfer(OenexaLiquidityPool.POOL_ADDRESS, params.recipient, amountOut);

      if (params.zeroForOne) {
        this.reserve0 += params.amountIn;
        this.reserve1 -= amountOut;
      } else {
        this.reserve1 += params.amountIn;
        this.reserve0 -= amountOut;
      }

      if (this.reserve0 * this.reserve1 < kBefore) {
        throw new Error('AMM: Constant product invariant violated.');
      }

      return amountOut;
    });
  }

  public getLpBalance(provider: string): bigint {
    return this.lpBalances.get(provider.toLowerCase()) || 0n;
  }

  private sqrt(y: bigint): bigint {
    if (y > 3n) {
      let z = y;
      let x = y / 2n + 1n;
      while (x < z) {
        z = x;
        x = (y / x + x) / 2n;
      }
      return z;
    } else if (y !== 0n) {
      return 1n;
    }
    return 0n;
  }
}
