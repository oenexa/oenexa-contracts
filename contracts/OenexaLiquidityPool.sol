// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

interface IERC20Token {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/**
 * @title OenexaLiquidityPool
 * @notice Hardened Constant-Product Automated Market Maker (x * y = k) for wONXC/quote pairs.
 * @dev Production security controls:
 * - Reentrancy guard on all state-mutating external functions.
 * - Full liquidity provisioning AND withdrawal (`addLiquidity`, `removeLiquidity`).
 * - First-depositor inflation protection (`MINIMUM_LIQUIDITY = 1000` burned to dead address).
 * - Slippage bounds (`minLiquidity`, `minAmount0`, `minAmount1`, `minAmountOut`).
 * - Transaction deadline enforcement (`block.timestamp <= deadline`).
 * - Actual received balance delta accounting + strict constant-product `k` invariant check.
 */
contract OenexaLiquidityPool {
    uint256 public constant MINIMUM_LIQUIDITY = 1000;
    address public constant DEAD_ADDRESS = address(0x000000000000000000000000000000000000dEaD);

    IERC20Token public immutable token0;
    IERC20Token public immutable token1;

    uint256 public reserve0;
    uint256 public reserve1;
    uint256 public totalLpSupply;
    uint256 private _locked = 1;

    mapping(address => uint256) public lpBalance;

    event Mint(address indexed sender, uint256 amount0, uint256 amount1, uint256 liquidity);
    event Burn(address indexed sender, uint256 amount0, uint256 amount1, uint256 liquidity, address indexed to);
    event Swap(address indexed sender, uint256 amountIn, uint256 amountOut, address indexed to, bool zeroForOne);

    modifier nonReentrant() {
        require(_locked == 1, "AMM: Reentrant call");
        _locked = 2;
        _;
        _locked = 1;
    }

    modifier ensureDeadline(uint256 deadline) {
        require(block.timestamp <= deadline, "AMM: Deadline expired");
        _;
    }

    constructor(address _token0, address _token1) {
        require(_token0 != address(0) && _token1 != address(0), "AMM: Zero token address");
        require(_token0 != _token1, "AMM: Identical tokens");
        token0 = IERC20Token(_token0);
        token1 = IERC20Token(_token1);
    }

    function addLiquidity(
        uint256 amount0,
        uint256 amount1,
        uint256 minLiquidity,
        uint256 deadline
    ) external nonReentrant ensureDeadline(deadline) returns (uint256 liquidity) {
        require(amount0 > 0 && amount1 > 0, "AMM: Zero deposit amount");

        uint256 bal0Before = token0.balanceOf(address(this));
        uint256 bal1Before = token1.balanceOf(address(this));
        require(token0.transferFrom(msg.sender, address(this), amount0), "AMM: Transfer0 failed");
        require(token1.transferFrom(msg.sender, address(this), amount1), "AMM: Transfer1 failed");

        uint256 actual0 = token0.balanceOf(address(this)) - bal0Before;
        uint256 actual1 = token1.balanceOf(address(this)) - bal1Before;
        require(actual0 > 0 && actual1 > 0, "AMM: Zero received amount");

        if (totalLpSupply == 0) {
            uint256 rootK = _sqrt(actual0 * actual1);
            require(rootK > MINIMUM_LIQUIDITY, "AMM: Initial liquidity below minimum");
            liquidity = rootK - MINIMUM_LIQUIDITY;
            lpBalance[DEAD_ADDRESS] += MINIMUM_LIQUIDITY;
            totalLpSupply += MINIMUM_LIQUIDITY;
        } else {
            uint256 l0 = (actual0 * totalLpSupply) / reserve0;
            uint256 l1 = (actual1 * totalLpSupply) / reserve1;
            liquidity = l0 < l1 ? l0 : l1;
        }

        require(liquidity > 0 && liquidity >= minLiquidity, "AMM: Insufficient liquidity minted");
        lpBalance[msg.sender] += liquidity;
        totalLpSupply += liquidity;

        reserve0 = token0.balanceOf(address(this));
        reserve1 = token1.balanceOf(address(this));

        emit Mint(msg.sender, actual0, actual1, liquidity);
    }

    function removeLiquidity(
        uint256 liquidity,
        uint256 minAmount0,
        uint256 minAmount1,
        address to,
        uint256 deadline
    ) external nonReentrant ensureDeadline(deadline) returns (uint256 amount0, uint256 amount1) {
        require(to != address(0), "AMM: Zero recipient");
        require(liquidity > 0, "AMM: Zero liquidity");
        require(lpBalance[msg.sender] >= liquidity, "AMM: Insufficient LP balance");
        require(totalLpSupply > 0, "AMM: Empty pool");

        uint256 bal0 = token0.balanceOf(address(this));
        uint256 bal1 = token1.balanceOf(address(this));

        amount0 = (liquidity * bal0) / totalLpSupply;
        amount1 = (liquidity * bal1) / totalLpSupply;
        require(amount0 > 0 && amount1 > 0, "AMM: Insufficient liquidity burned");
        require(amount0 >= minAmount0 && amount1 >= minAmount1, "AMM: Slippage limit exceeded");

        unchecked {
            lpBalance[msg.sender] -= liquidity;
            totalLpSupply -= liquidity;
        }

        require(token0.transfer(to, amount0), "AMM: Transfer0 failed");
        require(token1.transfer(to, amount1), "AMM: Transfer1 failed");

        reserve0 = token0.balanceOf(address(this));
        reserve1 = token1.balanceOf(address(this));

        emit Burn(msg.sender, amount0, amount1, liquidity, to);
    }

    function getAmountOut(uint256 amountIn, bool zeroForOne) public view returns (uint256 amountOut) {
        require(amountIn > 0, "AMM: Insufficient input");
        (uint256 resIn, uint256 resOut) = zeroForOne ? (reserve0, reserve1) : (reserve1, reserve0);
        require(resIn > 0 && resOut > 0, "AMM: Insufficient liquidity");
        uint256 amountInWithFee = amountIn * 997;
        uint256 numerator = amountInWithFee * resOut;
        uint256 denominator = (resIn * 1000) + amountInWithFee;
        amountOut = numerator / denominator;
    }

    function swap(
        uint256 amountIn,
        uint256 minAmountOut,
        bool zeroForOne,
        address to,
        uint256 deadline
    ) external nonReentrant ensureDeadline(deadline) returns (uint256 amountOut) {
        require(amountIn > 0, "AMM: Insufficient input");
        require(to != address(0) && to != address(token0) && to != address(token1), "AMM: Invalid recipient");

        (IERC20Token tokenIn, IERC20Token tokenOut, uint256 resIn, uint256 resOut) = zeroForOne
            ? (token0, token1, reserve0, reserve1)
            : (token1, token0, reserve1, reserve0);
        require(resIn > 0 && resOut > 0, "AMM: Insufficient liquidity");

        uint256 balInBefore = tokenIn.balanceOf(address(this));
        require(tokenIn.transferFrom(msg.sender, address(this), amountIn), "AMM: TransferIn failed");
        uint256 actualIn = tokenIn.balanceOf(address(this)) - balInBefore;
        require(actualIn > 0, "AMM: Zero received input");

        // 0.3% fee: actualInWithFee = actualIn * 997 / 1000
        uint256 amountInWithFee = actualIn * 997;
        uint256 numerator = amountInWithFee * resOut;
        uint256 denominator = (resIn * 1000) + amountInWithFee;
        amountOut = numerator / denominator;

        require(amountOut > 0 && amountOut < resOut, "AMM: Invalid output");
        require(amountOut >= minAmountOut, "AMM: Slippage limit exceeded");
        require(tokenOut.transfer(to, amountOut), "AMM: TransferOut failed");

        uint256 newRes0 = token0.balanceOf(address(this));
        uint256 newRes1 = token1.balanceOf(address(this));
        require(newRes0 * newRes1 >= reserve0 * reserve1, "AMM: Constant product invariant violated");

        reserve0 = newRes0;
        reserve1 = newRes1;

        emit Swap(msg.sender, actualIn, amountOut, to, zeroForOne);
    }

    function _sqrt(uint256 y) internal pure returns (uint256 z) {
        if (y > 3) {
            z = y;
            uint256 x = y / 2 + 1;
            while (x < z) {
                z = x;
                x = (y / x + x) / 2;
            }
        } else if (y != 0) {
            z = 1;
        }
    }
}
