# Monad Multisend (CSV → native MON or ERC-20 token transfers)

Simple CLI that reads a CSV with columns `name,address,amount`, sends native MON or ERC-20 tokens to each address, and logs `txhash` and `date` to `output/tx_log.csv`.

## 1) Install

```bash
npm install
```

## 2) Env setup

Do NOT commit secrets. Copy `config/env.example` to a local `.env` and fill values:

```bash
cp config/env.example .env
```

Required:
- `SENDER_PRIVATE_KEY` – EOA that funds the transfers

Optional/Provided RPCs:
- `MON_RPC_PRIMARY` – defaults to Monad Infra mainnet RPC
- `MON_RPC_SECONDARY` – fallback to monvision mainnet RPC
- `MON_RPC_USERNAME`/`MON_RPC_PASSWORD` – if your RPC requires Basic Auth

Optional Chain Configuration:
- `CHAIN_ID` – defaults to `143` (Monad mainnet). Can be overridden with `--chainId` flag

## 3) CSV format

Header row is required. Flexible column names accepted:
- name | Name | Nickname
- address | Address
- amount | Amount (as decimal string, e.g. `0.1234`)

Example:

```csv
name,address,amount
Alice,0x1111111111111111111111111111111111111111,0.1
Bob,0x2222222222222222222222222222222222222222,0.25
```

## 4) Run

### Send Native MON

Dry-run (no transactions):

```bash
npm run multisend -- --csv recipients.csv --dry-run
```

Send native MON (uses primary RPC by default):

```bash
npm run multisend -- --csv recipients.csv
```

### Send ERC-20 Tokens

To send ERC-20 tokens instead of native MON, use the `--token` flag with the token contract address:

```bash
npm run multisend -- --csv recipients.csv --token 0xYourTokenContractAddress
```

The script will automatically:
- Detect the token's decimals (supports any ERC-20 token)
- Parse amounts using the correct decimal places
- Use the token's `transfer()` function

### Additional Options

Use secondary RPC:

```bash
npm run multisend -- --csv recipients.csv --rpc secondary
```

Chain ID defaults to `143` (Monad mainnet) from `CHAIN_ID` env var, but can be overridden:

```bash
npm run multisend -- --csv recipients.csv --chainId 143
```

Send ERC-20 token with custom chainId:

```bash
npm run multisend -- --csv recipients.csv --token 0xYourTokenAddress --chainId 143
```

## 5) Output / idempotency

### Native MON Output

Transactions are logged to `output/tx_log.csv` with columns:

```
Team,Address,Amount (MON),Date,Tx hash
```

### ERC-20 Token Output

When using `--token`, the log includes an additional `Token` column:

```
Team,Address,Amount (<SYMBOL>),Token,Date,Tx hash
```

Date format is `M/D/YY` (e.g., `11/3/25`). 

**Deduplication:** If a row with the same `(Token, Address, Amount)` already exists in the log, it is skipped in future runs. This prevents duplicate sends for both native MON and ERC-20 tokens.

## Notes

- Supports both native MON and ERC-20 token transfers
- Automatically detects token decimals (supports tokens with any decimal places)
- Uses `ethers@6` for blockchain interactions
- No Hardhat or blockchain build tools are installed in this project
- For ERC-20 tokens: Ensure your sender wallet has sufficient token balance and has approved the contract (if required by the token)

