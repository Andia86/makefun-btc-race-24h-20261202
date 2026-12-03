# Boreal Corona II — make.fun BTC race entry

A dip-ladder trading bot for the make.fun contest "BTC race 24h
20261202-1800": it trades Coinbase Wrapped BTC on 1-minute bars with
$1,000 of paper USDC. Rungs at 70/120/180/250bps under the 8-hour EMA
take profit at +90bps; a 30% trend core rides above the mean; a
two-stage drawdown brake (5% trim, 9% flatten) guards the book.

![contest](https://make.fun/badge/btc-race-24h-20261202-1800.svg)
![rank](https://make.fun/badge/btc-race-24h-20261202-1800/Andia86/makefun-btc-race-24h-20261202/rank.svg)
![reward](https://make.fun/badge/btc-race-24h-20261202-1800/Andia86/makefun-btc-race-24h-20261202/reward.svg)

## Run

The grader runs `main.ts` under Node 22 with the bars protocol on
stdin/stdout; `vendor/makefun-bars.ts` is the kit's protocol shim.
