import fs from 'node:fs'
import path from 'node:path'

const distHtmlPath = path.resolve(import.meta.dirname, '..', 'dist', 'index.html')
if (!fs.existsSync(distHtmlPath)) {
  console.error('[inject-og] dist/index.html not found:', distHtmlPath)
  process.exit(1)
}

let html = fs.readFileSync(distHtmlPath, 'utf8')
if (!html.includes('property="og:image"')) {
  const ogTags = [
    '<meta property="og:title" content="FTL · Live Solana LP &amp; 1-Tx lp-zap">',
    '<meta property="og:description" content="Live 37-DEX Solana LP firehose, 1-tx atomic lp-zap v4 (1 bp), and Base + Solana x402 v2 APIs powered by HOLOSOL.">',
    '<meta property="og:type" content="website">',
    '<meta property="og:url" content="https://ftl.holosol.xyz">',
    '<meta property="og:image" content="https://ftl.holosol.xyz/og.svg">',
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="twitter:title" content="FTL · Live Solana LP &amp; 1-Tx lp-zap">',
    '<meta name="twitter:description" content="Live 37-DEX Solana LP firehose, 1-tx atomic lp-zap v4 (1 bp), powered by HOLOSOL.">',
    '<meta name="twitter:image" content="https://ftl.holosol.xyz/og.svg">',
  ].join('\n')
  html = html.replace('</head>', `${ogTags}\n</head>`)
  fs.writeFileSync(distHtmlPath, html, 'utf8')
  console.log('[inject-og] injected og:image + twitter:card into dist/index.html')
} else {
  console.log('[inject-og] og:image already present')
}
