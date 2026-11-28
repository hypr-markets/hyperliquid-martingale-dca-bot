<!-- hypr:header -->
<p align="center">
  <a href="https://hypr.markets?utm_source=github&utm_medium=martingale-bot&utm_campaign=readme&utm_content=logo"><img src="docs/hypr-markets-logo.png" alt="Hypr Markets" width="72" height="72"></a>
</p>

<h1 align="center">Hyperliquid Martingale & DCA Bot</h1>

<p align="center"><b>Safety orders, a take-profit that follows the average, and a stop-loss.</b><br>Free and open source, for Mac, Windows and Linux. Made by <a href="https://hypr.markets?utm_source=github&utm_medium=martingale-bot&utm_campaign=readme&utm_content=byline">Hypr Markets</a>.</p>

<p align="center">
  <a href="https://github.com/hypr-markets/hyperliquid-martingale-dca-bot/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/hypr-markets/hyperliquid-martingale-dca-bot?label=release&color=9ABFBB"></a>
  <a href="https://github.com/hypr-markets/hyperliquid-martingale-dca-bot/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/hypr-markets/hyperliquid-martingale-dca-bot/total?color=8FB3D4"></a>
  <img alt="Platforms" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-30343C">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-30343C"></a>
</p>

<p align="center">
  <a href="https://github.com/hypr-markets/hyperliquid-martingale-dca-bot/releases/latest/download/Hypr-Martingale-Bot-mac.dmg"><b>Download for Mac</b></a> &nbsp;·&nbsp;
  <a href="https://github.com/hypr-markets/hyperliquid-martingale-dca-bot/releases/latest/download/Hypr-Martingale-Bot-windows-setup.exe"><b>Download for Windows</b></a> &nbsp;·&nbsp;
  <a href="https://github.com/hypr-markets/hyperliquid-martingale-dca-bot/releases/latest/download/Hypr-Martingale-Bot-linux.AppImage">Linux</a> &nbsp;·&nbsp;
  <a href="https://app.hypr.markets/tools/hyperliquid-martingale-bot?utm_source=github&utm_medium=martingale-bot&utm_campaign=readme&utm_content=title">Website</a>
</p>

<p align="center"><img src="docs/screenshot-dashboard.png" alt="Hyperliquid Martingale & DCA Bot dashboard running in practice mode" width="900"></p>
<!-- /hypr:header -->




> **Read the risks section before you use it.** Martingale adds to a losing position. A long trend against you can
> lose most of the money you give the bot, and on leverage the position can be liquidated.

## What it does

Each cycle:

1. **Base order.** The bot buys at market (sells, for a short on perps).
2. **Safety orders.** It places the whole ladder of safety orders at once as resting limit orders, each one further
   from the base price and larger than the one before:
   - the first sits *price step %* away from the base price; each next gap is the last gap × *step scale*;
   - the first is *first safety order* USDC; each next one is the last one × *size multiplier* (2 = double).
3. **Take profit.** One limit order closes the whole position *take profit %* past the average entry. Every time a
   safety order fills, the average moves and the bot replaces the take profit for the new size and price.
4. **Stop-loss (optional, strongly recommended).** A stop order kept on Hyperliquid's side, *stop-loss %* past the
   last safety order. It works even while the app is closed. After a stop-loss the bot **stops** so you can decide
   what to do next.
5. **Repeat.** When the take profit fills, the bot records the cycle's profit (from the fills, after fees), cancels
   the safety orders that did not fill, waits the pause you set, and starts the next cycle. Turn *repeat cycles* off to
   run one cycle, or set *max cycles*.

On **spot** markets the bot is always long. It only ever sells the coins it bought in the current cycle, never the
rest of your holdings.

Worst case with the default settings (base $20, 5 safety orders from $20, step 1.5%, multiplier 2): if every safety
order fills the bot holds **$640** of the coin, and the last safety order sits **7.5% below** the first buy. The
dashboard shows both numbers, the full ladder and the money in use at every moment.

## Download

| System  | File |
| ------- | ---- |
| Mac     | [Hypr-Martingale-Bot-mac.dmg](https://github.com/hypr-markets/hyperliquid-martingale-dca-bot/releases/latest/download/Hypr-Martingale-Bot-mac.dmg) |
| Windows | [Hypr-Martingale-Bot-windows-setup.exe](https://github.com/hypr-markets/hyperliquid-martingale-dca-bot/releases/latest/download/Hypr-Martingale-Bot-windows-setup.exe) |
| Linux   | [Hypr-Martingale-Bot-linux.AppImage](https://github.com/hypr-markets/hyperliquid-martingale-dca-bot/releases/latest/download/Hypr-Martingale-Bot-linux.AppImage) |

The builds are not code-signed yet. On Windows, if SmartScreen warns you, choose **More info**, then **Run anyway**.
On a Mac, open the app once, choose **Done** when macOS says it cannot verify it, then go to **System Settings >
Privacy & Security** and choose **Open Anyway**.

## Practice mode

The app opens in practice mode: live Hyperliquid prices, pretend money, nothing is sent to the exchange. Practice
fills include trading fees, so you can watch whole cycles (and a stop-loss) before you risk
anything. Practice fills are simpler than the real order book (no partial fills, no liquidation), so live results will
differ.

## Connecting your account

1. Switch to **Live** and press **Connect**. The app creates a local trading key on your computer. It is stored
   encrypted and **cannot withdraw funds**: Hyperliquid only lets it place and cancel orders.
2. Approve that key on <https://app.hypr.markets/tools/connect> with the wallet that holds your
   Hyperliquid account.
3. Choose your settings and press **Start**.

Keep enough USDC in the account for the whole ladder: resting safety orders need the money set aside from the start.
On perps, do not hold another position in the same market: the bot refuses to start if you do.

## Risks

- **Martingale doubles down on losing positions.** Every safety order adds more as the price moves against you.
- **A long trend against you fills every safety order.** You can lose most of the money in the bot, and on leverage
  the position can be **liquidated** before the stop-loss or the last safety order is reached.
- **Use the stop-loss.** Without it there is no exit if the price keeps going. Even with it, a fast move can fill at a
  worse price than the trigger.
- **Past cycles do not predict the next one.** Many small take profits can be wiped out by one bad cycle.
- **Fees add up.** Small take-profit percentages leave little after fees.
- Software can fail and connections can drop. Start with small sizes, use practice mode first, and only use money you
  can afford to lose. Nothing here is financial advice.

The safety limits panel (max loss, max order size, max position size, close on stop) is checked in the app before any
order is sent.

## Build from source

```
npm install
node scripts/build-app.mjs martingale-bot
npx electron apps/martingale-bot
```

Run the tests with `npx vitest run apps/martingale-bot`.

<!-- hypr:more -->
## Screenshots

<p align="center"><img src="docs/screenshot-welcome.png" alt="Welcome screen: practice mode or connect your Hyperliquid account" width="900"></p>

## More free Hyperliquid tools by Hypr Markets

- [Hyperliquid Grid Bot](https://github.com/hypr-markets/hyperliquid-grid-bot): free grid trading bot for Hyperliquid perps and spot.
- [Hyperliquid Copy Trading Bot](https://github.com/hypr-markets/hyperliquid-copy-trading-bot): copy any Hyperliquid wallet or vault automatically.
- [Hyperliquid Trading Bot](https://github.com/hypr-markets/hyperliquid-trading-bot): EMA cross, RSI, breakout and DCA strategies with stop-loss and take-profit.
- [Hyperliquid Portfolio Rebalancer](https://github.com/hypr-markets/hyperliquid-portfolio-rebalancer): hold a target crypto mix and rebalance automatically.
- [Hyperliquid Funding Rate Arbitrage Bot](https://github.com/hypr-markets/hyperliquid-funding-rate-arbitrage-bot): delta-neutral spot long + perp short that collects funding.
- [Hyperliquid Telegram & Discord Signal Bot](https://github.com/hypr-markets/hyperliquid-telegram-discord-signal-bot): auto-trade Telegram and Discord signals on Hyperliquid.

All apps, guides and calculators: [hypr.markets](https://hypr.markets?utm_source=github&utm_medium=martingale-bot&utm_campaign=readme&utm_content=more) · [Free Hyperliquid tools](https://app.hypr.markets/downloads?utm_source=github&utm_medium=martingale-bot&utm_campaign=readme&utm_content=more) · [Hyperliquid calculators](https://app.hypr.markets/tools?utm_source=github&utm_medium=martingale-bot&utm_campaign=readme&utm_content=more)
<!-- /hypr:more -->

## License

MIT
