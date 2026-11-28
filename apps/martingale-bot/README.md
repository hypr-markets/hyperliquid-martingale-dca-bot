# Hypr Martingale Bot

A free desktop app for Mac, Windows and Linux that runs DCA / martingale cycles with safety orders on any
[Hyperliquid](https://hyperliquid.xyz) perp or spot market. It works like the "safety orders" bots you may know from
other platforms, but runs on your own computer and trades your own Hyperliquid account.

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
| Mac     | [Hypr-Martingale-Bot-mac.dmg](https://github.com/hypr-markets/hypr-martingale-bot/releases/latest/download/Hypr-Martingale-Bot-mac.dmg) |
| Windows | [Hypr-Martingale-Bot-windows-setup.exe](https://github.com/hypr-markets/hypr-martingale-bot/releases/latest/download/Hypr-Martingale-Bot-windows-setup.exe) |
| Linux   | [Hypr-Martingale-Bot-linux.AppImage](https://github.com/hypr-markets/hypr-martingale-bot/releases/latest/download/Hypr-Martingale-Bot-linux.AppImage) |

The builds are not code-signed yet. On Windows, if SmartScreen warns you, choose **More info**, then **Run anyway**.
On a Mac, open the app once, choose **Done** when macOS says it cannot verify it, then go to **System Settings >
Privacy & Security** and choose **Open Anyway**.

## Practice mode

The app opens in practice mode: live Hyperliquid prices, pretend money, nothing is sent to the exchange. Practice
fills include the trading fees and the builder fee, so you can watch whole cycles (and a stop-loss) before you risk
anything. Practice fills are simpler than the real order book (no partial fills, no liquidation), so live results will
differ.

## Connecting your account

1. Switch to **Live** and press **Connect**. The app creates a local trading key on your computer. It is stored
   encrypted and **cannot withdraw funds**: Hyperliquid only lets it place and cancel orders.
2. Approve that key and the builder fee on <https://app.hypr.markets/tools/connect> with the wallet that holds your
   Hyperliquid account.
3. Choose your settings and press **Start**.

Keep enough USDC in the account for the whole ladder: resting safety orders need the money set aside from the start.
On perps, do not hold another position in the same market: the bot refuses to start if you do.

## Fee

The app is free. Every live order includes the Hypr Markets builder fee of **0.05%** of the order value, paid to
builder address `0xeA6Ffd17204a06133a91482B15A185CfAD5E743a`. This is on top of Hyperliquid's own trading fees. You
approve it once on the connect page and can revoke it on Hyperliquid at any time. Practice mode charges it in
pretend money so the numbers match.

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

## License

MIT
