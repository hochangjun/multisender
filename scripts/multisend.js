#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { parse } from 'csv-parse/sync';
import dotenv from 'dotenv';
import { ethers } from 'ethers';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return fallback;
  return process.argv[idx + 1];
}

function getFlag(flag) {
  return process.argv.includes(flag);
}

function loadEnv() {
  const explicitPath = getArg('--env');
  const candidates = [];
  if (explicitPath) candidates.push(path.resolve(process.cwd(), explicitPath));
  // Common locations
  const projectRoot = path.resolve(__dirname, '..');
  candidates.push(path.resolve(process.cwd(), '.env'));
  candidates.push(path.resolve(projectRoot, '.env'));
  candidates.push(path.resolve(projectRoot, 'config/.env'));

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      dotenv.config({ path: p });
      console.log(`Loaded env from: ${p}`);
      return;
    }
  }
  // Fallback to default search (may succeed if .env elsewhere in CWD)
  dotenv.config();
}

loadEnv();

// Standard ERC-20 ABI (only functions we need)
const ERC20_ABI = [
  'function transfer(address to, uint256 amount) returns (bool)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)'
];

function printUsageAndExit() {
  console.log(
    'Usage: node scripts/multisend.js --csv <path> [--token <address>] [--rpc primary|secondary] [--dry-run] [--chainId <id>]' 
  );
  console.log('  --token <address>  ERC-20 token contract address (optional, defaults to native MON)');
  process.exit(1);
}

// getArg/getFlag moved above for env loading

function buildRpcUrl({ which }) {
  const primary = process.env.MON_RPC_PRIMARY || '';
  const secondary = process.env.MON_RPC_SECONDARY || '';
  const username = process.env.MON_RPC_USERNAME || '';
  const password = process.env.MON_RPC_PASSWORD || '';

  const base = which === 'secondary' ? secondary : primary || secondary;
  if (!base) {
    throw new Error('No RPC endpoint configured. Set MON_RPC_PRIMARY or MON_RPC_SECONDARY.');
  }

  // If credentials provided and not already embedded, embed Basic Auth into URL
  if (username && password && !/^https?:\/\/[\w.-]+:[^@]+@/i.test(base)) {
    try {
      const u = new URL(base);
      u.username = username;
      u.password = password;
      return u.toString();
    } catch (e) {
      // Fallback: naive concat
      const withoutProto = base.replace(/^https?:\/\//i, '');
      return `https://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${withoutProto}`;
    }
  }
  return base;
}

function readCsvRows(csvPath) {
  const content = fs.readFileSync(csvPath, 'utf8');
  const records = parse(content, {
    columns: true,
    skip_empty_lines: true,
    trim: true
  });
  return records;
}

function validateRow(row, index, decimals = 18) {
  const name = String(row.name || row.Name || row.Nickname || '').trim();
  const address = String(row.address || row.Address || '').trim();
  const amountStr = String(row.amount || row.Amount || '').trim();

  if (!address || !ethers.isAddress(address)) {
    throw new Error(`Row ${index + 2}: invalid address '${address}'`);
  }
  if (!amountStr) {
    throw new Error(`Row ${index + 2}: missing amount`);
  }

  let amount;
  try {
    amount = ethers.parseUnits(amountStr, decimals);
  } catch (e) {
    throw new Error(`Row ${index + 2}: invalid amount '${amountStr}'`);
  }

  return { name, address, amount, amountStr };
}

function ensureDir(p) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

function readExistingLog(logPath, tokenAddress = null) {
  if (!fs.existsSync(logPath)) return new Map();
  const content = fs.readFileSync(logPath, 'utf8');
  const rows = parse(content, { columns: true, skip_empty_lines: true, trim: true });
  const sent = new Map();
  for (const r of rows) {
    const addr = String(r.address || r.Address || '').toLowerCase();
    const amt = String(r.amount || r['Amount (MON)'] || r['Amount'] || '').trim();
    const token = String(r.token || r['Token'] || '').toLowerCase();
    if (!addr || !amt) continue;
    // Include token address in key for proper deduplication
    const tokenKey = token || (tokenAddress ? tokenAddress.toLowerCase() : 'native');
    const key = `${tokenKey}::${addr}::${amt}`;
    sent.set(key, r);
  }
  return sent;
}

async function main() {
  const csvPath = getArg('--csv');
  const tokenAddress = getArg('--token');
  const whichRpc = getArg('--rpc', 'primary');
  const dryRun = getFlag('--dry-run');
  // Chain ID: command line flag overrides env var, which defaults to 143 (Monad mainnet)
  const chainIdFromEnv = process.env.CHAIN_ID ? Number(process.env.CHAIN_ID) : 143;
  const chainIdOverride = getArg('--chainId') ? Number(getArg('--chainId')) : chainIdFromEnv;
  const maxFeeGwei = getArg('--maxFeeGwei');
  const maxPrioGwei = getArg('--maxPrioGwei');
  const delayMs = Number(getArg('--delay-ms', '0')) || 0;

  if (!csvPath) printUsageAndExit();

  // Validate token address if provided
  if (tokenAddress && !ethers.isAddress(tokenAddress)) {
    console.error(`Invalid token address: ${tokenAddress}`);
    process.exit(1);
  }

  if (!process.env.SENDER_PRIVATE_KEY) {
    const projectRoot = path.resolve(__dirname, '..');
    const checked = [
      path.resolve(process.cwd(), '.env'),
      path.resolve(projectRoot, '.env'),
      path.resolve(projectRoot, 'config/.env')
    ]
      .map(p => `${p} ${fs.existsSync(p) ? '(exists)' : '(missing)'}`)
      .join('\n');
    console.error('Missing SENDER_PRIVATE_KEY in environment. Ensure .env exists or pass --env <path>.');
    console.error('Checked locations:\n' + checked);
    process.exit(1);
  }

  const rpcUrl = buildRpcUrl({ which: whichRpc });
  const provider = new ethers.JsonRpcProvider(rpcUrl, chainIdOverride);
  const wallet = new ethers.Wallet(process.env.SENDER_PRIVATE_KEY, provider);
  
  console.log(`Chain ID: ${chainIdOverride}`);

  // Get token info if ERC-20 token is specified
  let tokenContract = null;
  let tokenDecimals = 18;
  let tokenSymbol = 'MON';
  let isNative = true;

  if (tokenAddress) {
    isNative = false;
    tokenContract = new ethers.Contract(tokenAddress, ERC20_ABI, provider);
    try {
      tokenDecimals = await tokenContract.decimals();
      try {
        tokenSymbol = await tokenContract.symbol();
      } catch (e) {
        // Some tokens don't implement symbol(), use address
        tokenSymbol = tokenAddress.slice(0, 10) + '...';
      }
      console.log(`Token: ${tokenSymbol} (${tokenAddress}), decimals: ${tokenDecimals}`);
    } catch (e) {
      console.error(`Failed to read token info from ${tokenAddress}:`, e.message);
      process.exit(1);
    }
  }

  const inputRows = readCsvRows(csvPath);
  const normalized = inputRows.map((row, idx) => validateRow(row, idx, tokenDecimals));

  ensureDir(path.join(__dirname, '..', 'output'));
  const logPath = path.join(__dirname, '..', 'output', 'tx_log.csv');
  const sentMap = readExistingLog(logPath, tokenAddress);

  const tokenLabel = isNative ? 'MON' : tokenSymbol;
  console.log(`Loaded ${normalized.length} rows. Dry run: ${dryRun ? 'yes' : 'no'}. Using RPC: ${whichRpc}`);
  console.log(`Sender: ${wallet.address}`);
  console.log(`Token: ${isNative ? 'Native MON' : `${tokenSymbol} (${tokenAddress})`}`);

  // Update header to include token info (only if file doesn't exist)
  // Note: If switching between native and token, you may need to manually update the header
  if (!fs.existsSync(logPath)) {
    const header = isNative 
      ? 'Team,Address,Amount (MON),Date,Tx hash\n'
      : `Team,Address,Amount (${tokenSymbol}),Token,Date,Tx hash\n`;
    fs.writeFileSync(logPath, header);
  }

  let nextNonce = await provider.getTransactionCount(wallet.address, 'pending');
  const feeData = await provider.getFeeData();
  const defaultMaxFee = maxFeeGwei ? ethers.parseUnits(maxFeeGwei, 'gwei') : (feeData.maxFeePerGas || undefined);
  const defaultMaxPrio = maxPrioGwei ? ethers.parseUnits(maxPrioGwei, 'gwei') : (feeData.maxPriorityFeePerGas || undefined);

  for (const row of normalized) {
    const tokenKey = tokenAddress ? tokenAddress.toLowerCase() : 'native';
    const key = `${tokenKey}::${row.address.toLowerCase()}::${row.amountStr}`;
    if (sentMap.has(key)) {
      console.log(`Skip (already sent): name=${row.name || ''} address=${row.address} amount=${row.amountStr} ${tokenLabel}`);
      continue;
    }

    if (dryRun) {
      console.log(`[DRY] Would send ${row.amountStr} ${tokenLabel} to ${row.address} (name=${row.name || ''})`);
      continue;
    }

    function formatDateMDYY(d) {
      const mm = d.getMonth() + 1;
      const dd = d.getDate();
      const yy = String(d.getFullYear()).slice(-2);
      return `${mm}/${dd}/${yy}`;
    }

    try {
      let tx;
      if (isNative) {
        // Native MON transfer
        const txReq = {
          to: row.address,
          value: row.amount,
          nonce: nextNonce,
          maxFeePerGas: defaultMaxFee,
          maxPriorityFeePerGas: defaultMaxPrio
        };
        tx = await wallet.sendTransaction(txReq);
      } else {
        // ERC-20 token transfer
        const tokenContractWithSigner = tokenContract.connect(wallet);
        tx = await tokenContractWithSigner.transfer(row.address, row.amount, {
          nonce: nextNonce,
          maxFeePerGas: defaultMaxFee,
          maxPriorityFeePerGas: defaultMaxPrio
        });
      }

      console.log(`Sent -> name=${row.name || ''} address=${row.address} amount=${row.amountStr} ${tokenLabel} tx=${tx.hash}`);
      const datePretty = formatDateMDYY(new Date());
      
      if (isNative) {
        fs.appendFileSync(
          logPath,
          `${JSON.stringify(row.name || '')},${row.address},${row.amountStr},${datePretty},${tx.hash}\n`
        );
      } else {
        fs.appendFileSync(
          logPath,
          `${JSON.stringify(row.name || '')},${row.address},${row.amountStr},${tokenAddress},${datePretty},${tx.hash}\n`
        );
      }
      
      nextNonce += 1;
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    } catch (err) {
      const msg = String(err?.message || err);
      // If nonce errors occur, refresh pending nonce and continue to next row
      if (/nonce too low|already been used|NONCE_EXPIRED/i.test(msg)) {
        const refreshed = await provider.getTransactionCount(wallet.address, 'pending');
        nextNonce = Math.max(nextNonce + 1, refreshed);
      } else if (/higher priority/i.test(msg)) {
        // Avoid replacement conflicts by moving to next nonce
        nextNonce += 1;
      }
      console.error(`Failed to send to name=${row.name || ''} address=${row.address} amount=${row.amountStr} ${tokenLabel}:`, msg);
    }
  }

  console.log(`Done. Log: ${logPath}`);
}

main().catch((e) => {
  console.error('Fatal error:', e?.message || e);
  process.exit(1);
});


