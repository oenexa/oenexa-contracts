// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/**
 * @title WrappedONXC (wONXC)
 * @notice Bridge-backed 18-decimal ERC-20 representation of native ONXC (9 decimals on ONX Chain).
 * @dev Exact conversion invariant: 1 native nano-ONXC = 1,000,000,000 (1e9) wrapped base units.
 *
 * Security controls:
 * - Role separation: admin (2-step transfer), bridge (mint only), pauser (emergency halt only).
 * - Strict hard cap: totalSupply() <= MAX_WRAPPED_SUPPLY (100,000,000 * 1e18).
 * - Replay protection: every native depositId (bytes32) can be minted at most once.
 * - Fractional dust protection: burnToNative rejects any amount not divisible by DECIMAL_SCALE (1e9).
 * - Rate limiting: per-transaction and per-epoch mint ceilings bound blast radius on bridge compromise.
 * - No automatic activation: requires explicit governance wiring of a verified bridge contract.
 */
contract WrappedONXC {
    string public constant name = "Wrapped ONXC";
    string public constant symbol = "wONXC";
    uint8 public constant decimals = 18;
    uint8 public constant NATIVE_DECIMALS = 9;
    uint256 public constant DECIMAL_SCALE = 1e9; // 10^(18 - 9)
    uint256 public constant MAX_NATIVE_SUPPLY_NANO = 100_000_000 * 1e9;
    uint256 public constant MAX_WRAPPED_SUPPLY = MAX_NATIVE_SUPPLY_NANO * DECIMAL_SCALE;

    address public admin;
    address public pendingAdmin;
    address public bridge;
    address public pauser;
    bool public paused;

    uint256 public maxMintPerTxNative;
    uint256 public epochDurationSeconds;
    uint256 public maxMintPerEpochNative;
    uint256 public currentEpochStart;
    uint256 public currentEpochMintedNative;

    uint256 private _totalSupply;
    uint256 public totalMintedNativeNano;
    uint256 public totalBurnedNativeNano;
    uint256 public burnNonce;

    mapping(address => uint256) private _balances;
    mapping(address => mapping(address => uint256)) private _allowances;
    mapping(bytes32 => bool) public processedDeposits;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event BridgeMint(
        bytes32 indexed sourceDepositId,
        address indexed recipient,
        uint256 nativeNanoAmount,
        uint256 wrappedAmount
    );
    event BridgeBurn(
        uint256 indexed burnNonce,
        address indexed sender,
        bytes32 indexed onxRecipient,
        uint256 nativeNanoAmount,
        uint256 wrappedAmount
    );
    event BridgeUpdated(address indexed oldBridge, address indexed newBridge);
    event PauserUpdated(address indexed oldPauser, address indexed newPauser);
    event AdminTransferProposed(address indexed currentAdmin, address indexed pendingAdmin);
    event AdminTransferred(address indexed oldAdmin, address indexed newAdmin);
    event MintLimitsUpdated(uint256 maxMintPerTxNative, uint256 maxMintPerEpochNative, uint256 epochDurationSeconds);
    event Paused(address indexed account);
    event Unpaused(address indexed account);

    modifier onlyAdmin() {
        require(msg.sender == admin, "wONXC: caller is not admin");
        _;
    }

    modifier onlyBridge() {
        require(msg.sender == bridge, "wONXC: caller is not bridge");
        _;
    }

    modifier onlyPauserOrAdmin() {
        require(msg.sender == pauser || msg.sender == admin, "wONXC: unauthorized pauser");
        _;
    }

    modifier whenNotPaused() {
        require(!paused, "wONXC: paused");
        _;
    }

    constructor(
        address _admin,
        address _bridge,
        address _pauser,
        uint256 _maxMintPerTxNative,
        uint256 _maxMintPerEpochNative,
        uint256 _epochDurationSeconds
    ) {
        require(_admin != address(0), "wONXC: zero admin");
        require(_bridge != address(0), "wONXC: zero bridge");
        require(_pauser != address(0), "wONXC: zero pauser");
        require(_admin != _bridge, "wONXC: admin and bridge must be separated");
        require(_maxMintPerTxNative > 0 && _maxMintPerEpochNative >= _maxMintPerTxNative, "wONXC: invalid mint limits");
        require(_epochDurationSeconds >= 60, "wONXC: epoch duration too short");

        admin = _admin;
        bridge = _bridge;
        pauser = _pauser;
        maxMintPerTxNative = _maxMintPerTxNative;
        maxMintPerEpochNative = _maxMintPerEpochNative;
        epochDurationSeconds = _epochDurationSeconds;
        currentEpochStart = block.timestamp;
    }

    function totalSupply() external view returns (uint256) {
        return _totalSupply;
    }

    function outstandingNativeLiabilitiesNano() external view returns (uint256) {
        return _totalSupply / DECIMAL_SCALE;
    }

    function balanceOf(address account) external view returns (uint256) {
        return _balances[account];
    }

    function allowance(address tokenOwner, address spender) external view returns (uint256) {
        return _allowances[tokenOwner][spender];
    }

    function transfer(address to, uint256 amount) external whenNotPaused returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external whenNotPaused returns (bool) {
        _approve(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external whenNotPaused returns (bool) {
        uint256 currentAllowance = _allowances[from][msg.sender];
        require(currentAllowance >= amount, "wONXC: insufficient allowance");
        unchecked {
            _approve(from, msg.sender, currentAllowance - amount);
        }
        _transfer(from, to, amount);
        return true;
    }

    /**
     * @notice Mints wrapped ONXC for a verified finalized native ONX Chain escrow deposit.
     * @param sourceDepositId Unique canonical deposit identifier from ONX Chain escrow.
     * @param recipient Destination EVM address.
     * @param nativeNanoAmount Native ONXC amount in 9-decimal nano-ONXC base units.
     */
    function mintFromNative(
        bytes32 sourceDepositId,
        address recipient,
        uint256 nativeNanoAmount
    ) external onlyBridge whenNotPaused returns (uint256 wrappedAmount) {
        require(sourceDepositId != bytes32(0), "wONXC: zero deposit id");
        require(!processedDeposits[sourceDepositId], "wONXC: deposit already minted");
        require(recipient != address(0), "wONXC: zero recipient");
        require(nativeNanoAmount > 0, "wONXC: zero native amount");
        require(nativeNanoAmount <= maxMintPerTxNative, "wONXC: exceeds per-tx mint cap");

        if (block.timestamp >= currentEpochStart + epochDurationSeconds) {
            currentEpochStart = block.timestamp;
            currentEpochMintedNative = 0;
        }
        require(currentEpochMintedNative + nativeNanoAmount <= maxMintPerEpochNative, "wONXC: exceeds epoch mint cap");

        wrappedAmount = nativeNanoAmount * DECIMAL_SCALE;
        require(_totalSupply + wrappedAmount <= MAX_WRAPPED_SUPPLY, "wONXC: exceeds 100M ONXC hard cap");

        processedDeposits[sourceDepositId] = true;
        currentEpochMintedNative += nativeNanoAmount;
        totalMintedNativeNano += nativeNanoAmount;
        _totalSupply += wrappedAmount;
        _balances[recipient] += wrappedAmount;

        emit Transfer(address(0), recipient, wrappedAmount);
        emit BridgeMint(sourceDepositId, recipient, nativeNanoAmount, wrappedAmount);
    }

    /**
     * @notice Burns wrapped ONXC to authorize native ONXC release on ONX Chain.
     * @dev Rejects amounts that are not exact multiples of DECIMAL_SCALE (1e9) so no dust is lost.
     * @param wrappedAmount Exact 18-decimal amount to burn (must satisfy wrappedAmount % 1e9 == 0).
     * @param onxRecipient Canonical 32-byte ONX Chain destination address (SHA-3-256 of ML-DSA-65 pubkey).
     */
    function burnToNative(
        uint256 wrappedAmount,
        bytes32 onxRecipient
    ) external whenNotPaused returns (uint256 nativeNanoAmount, uint256 nonce) {
        require(onxRecipient != bytes32(0), "wONXC: zero ONX recipient");
        require(wrappedAmount > 0, "wONXC: zero burn amount");
        require(wrappedAmount % DECIMAL_SCALE == 0, "wONXC: fractional dust below 1 nano-ONXC rejected");
        require(_balances[msg.sender] >= wrappedAmount, "wONXC: insufficient balance");

        nativeNanoAmount = wrappedAmount / DECIMAL_SCALE;
        nonce = ++burnNonce;

        unchecked {
            _balances[msg.sender] -= wrappedAmount;
            _totalSupply -= wrappedAmount;
        }
        totalBurnedNativeNano += nativeNanoAmount;

        emit Transfer(msg.sender, address(0), wrappedAmount);
        emit BridgeBurn(nonce, msg.sender, onxRecipient, nativeNanoAmount, wrappedAmount);
    }

    function pause() external onlyPauserOrAdmin {
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyAdmin {
        paused = false;
        emit Unpaused(msg.sender);
    }

    function setBridge(address newBridge) external onlyAdmin {
        require(newBridge != address(0) && newBridge != admin, "wONXC: invalid bridge");
        emit BridgeUpdated(bridge, newBridge);
        bridge = newBridge;
    }

    function setPauser(address newPauser) external onlyAdmin {
        require(newPauser != address(0), "wONXC: zero pauser");
        emit PauserUpdated(pauser, newPauser);
        pauser = newPauser;
    }

    function setMintLimits(
        uint256 _maxMintPerTxNative,
        uint256 _maxMintPerEpochNative,
        uint256 _epochDurationSeconds
    ) external onlyAdmin {
        require(_maxMintPerTxNative > 0 && _maxMintPerEpochNative >= _maxMintPerTxNative, "wONXC: invalid limits");
        require(_epochDurationSeconds >= 60, "wONXC: epoch too short");
        maxMintPerTxNative = _maxMintPerTxNative;
        maxMintPerEpochNative = _maxMintPerEpochNative;
        epochDurationSeconds = _epochDurationSeconds;
        emit MintLimitsUpdated(_maxMintPerTxNative, _maxMintPerEpochNative, _epochDurationSeconds);
    }

    function proposeAdmin(address newAdmin) external onlyAdmin {
        require(newAdmin != address(0) && newAdmin != bridge, "wONXC: invalid pending admin");
        pendingAdmin = newAdmin;
        emit AdminTransferProposed(admin, newAdmin);
    }

    function acceptAdmin() external {
        require(msg.sender == pendingAdmin, "wONXC: not pending admin");
        emit AdminTransferred(admin, pendingAdmin);
        admin = pendingAdmin;
        pendingAdmin = address(0);
    }

    function _transfer(address from, address to, uint256 amount) internal {
        require(from != address(0), "wONXC: transfer from zero");
        require(to != address(0), "wONXC: transfer to zero");
        require(_balances[from] >= amount, "wONXC: insufficient balance");
        unchecked {
            _balances[from] -= amount;
            _balances[to] += amount;
        }
        emit Transfer(from, to, amount);
    }

    function _approve(address tokenOwner, address spender, uint256 amount) internal {
        require(tokenOwner != address(0), "wONXC: approve from zero");
        require(spender != address(0), "wONXC: approve to zero");
        _allowances[tokenOwner][spender] = amount;
        emit Approval(tokenOwner, spender, amount);
    }
}
