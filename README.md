# Yufti

**Bid in secret. Highest bidder wins, but pays the second-highest price.**

Yufti is a sealed-bid, second-price SPL token auction on Solana, written in [Qora](https://github.com/Qorasdk/Qora). It is sealed bids in a language with no hash function: the commitment is a PDA address.

**Program ID (Devnet):** [`DGbEA2a6DH65vRyWUyymZj8zbQJ9D14ApLhJxw2z2nVJ`](https://explorer.solana.com/address/DGbEA2a6DH65vRyWUyymZj8zbQJ9D14ApLhJxw2z2nVJ?cluster=devnet)

**Watch the bids open:** [webski101.github.io/yufti](https://webski101.github.io/yufti/)

[![Yufti replaying a real Devnet auction](web/og.png)](https://webski101.github.io/yufti/)

## In 60 seconds

On a public chain, an open auction shows every bid to everyone. Bidders wait, snipe and shade their bids. Yufti hides the bids until bidding is over, and charges the winner the second-highest bid, so bidding what the item is worth to you is the sensible strategy.

```mermaid
flowchart TD
    C["create_auction<br/>seller locks tokens in a vault"] --> B["commit_bid<br/>commitment + identical deposit"]
    B -->|after commit_end| R["reveal_bid<br/>amount + salt must re-derive the seal"]
    R -->|after reveal_end, valid bid| S["settle<br/>winner gets tokens, seller gets second price"]
    R -->|after reveal_end, no valid bid| K["reclaim<br/>seller takes the tokens back"]
    R -->|after reveal_end| L["refund_loser<br/>full deposit back"]
    B -->|never revealed| F["forfeit<br/>bond locked forever, rest returned"]
    R -->|after grace_end, still unsettled| X["expire<br/>for example, the vault is frozen"]
    X --> K
    X --> L
```

1. **Commit.** Each bidder locks the same deposit and stores a 32-byte commitment. The deposit says nothing about the bid.
2. **Reveal.** Each bidder publishes the amount and salt. The program re-derives the address and compares it with the commitment.
3. **Settle.** Anyone can trigger it. The winner pays `max(second bid, reserve)` and gets the rest of the deposit back.

The [reveal page](https://webski101.github.io/yufti/) replays both Devnet auctions below, transaction by transaction. Sealed bids show as ciphertext and turn into prices as they open. It also creates a salt and commitment in your browser. To run it locally, use `npm run web` and open http://127.0.0.1:8080/web/.

## Why the PDA commitment works

Qora has no hash builtin. It does have canonical PDA derivation, and a PDA is a SHA-256 digest of its seeds, the bump and the program ID. So the commitment is the address of an account that does not exist yet:

```text
commitment = PDA["bid", auction, bidder, amount (u64 LE), salt (32 random bytes)]
```

`commit_bid` stores that address as opaque data. `reveal_bid` creates the account:

```qora
opened: Init<PDA<Opened>>[payer: bidder, seeds: ["bid", auction.key, bidder.key, amount, salt]]
...
require(opened.key == envelope.commitment, YuftiError::SealBroken);
```

`Init<PDA<...>>` makes Qora derive the canonical address from the revealed values and refuse any other account. The `require` then ties that address to the one sealed earlier.

- **Hiding.** The random 32-byte salt makes guessing amounts useless. Before reveal, the chain shows only the digest, the bidder and the deposit.
- **Binding.** A bidder who wants to open one seal in two ways has to find a SHA-256 collision.
- **No copying.** `bidder` and `auction` are seeds. A copied commitment cannot be opened by the copier, or in another auction.
- **No ambiguity.** PDA seeds are concatenated without separators, but every seed here has a fixed width, so two different bids cannot encode to the same bytes.
- **No blocking.** Sending lamports to the address in advance does not stop the reveal. This is tested.

The `Opened` account is not only a check. It becomes the revealed bid and holds the deposit until settlement or refund.

## Instructions

| Instruction | Who | When | Effect |
| --- | --- | --- | --- |
| `create_auction` | seller | any time | Creates a vault owned by the auction PDA and moves the tokens in |
| `commit_bid` | any wallet except the seller | up to `commit_end` | Stores the commitment and locks the deposit |
| `reveal_bid` | the bidder | after `commit_end`, up to `reveal_end` | Checks the seal, ranks the bid, moves the deposit to `Opened`, closes `Envelope` |
| `settle` | anyone | after `reveal_end`, while `Open` | Tokens to the winner, price to the seller, rest of the deposit to the winner |
| `refund_loser` | anyone | after `reveal_end` | Returns the deposit to the recorded bidder, never to the current leader |
| `forfeit` | anyone | after `reveal_end` | Locks an unrevealed bidder's bond in the auction PDA and returns the rest |
| `expire` | anyone | after `grace_end`, while `Open` with a leader | Ends an auction that could not settle and makes the leader refundable |
| `reclaim` | seller | after expiry, or after `reveal_end` with no valid bid | Returns the tokens and closes the vault |

Bids below the reserve are revealed and refunded but never ranked. A tie goes to the first reveal. Each phase lasts 1 to 1,512,000 slots.

## Accounts

| Account | Seeds | Holds |
| --- | --- | --- |
| `Auction` | `"auction", seller, auction_id` | Parameters, phase ends, `highest`, `second`, `leader`, counts, `Status`, forfeited bonds |
| `Envelope` | `"envelope", auction, bidder` | The commitment and the deposit |
| `Opened` | `"bid", auction, bidder, amount, salt` | The revealed amount and the deposit |
| Vault | fresh keypair, SPL token account owned by the auction PDA | The tokens |

`Status` is `Open`, `Settled`, `Expired` or `Reclaimed`. Errors start at 1024. The generated IDL is [idl/yufti.json](idl/yufti.json).

## Security model

| Threat | Defence |
| --- | --- |
| Reading bids early | Salted commitment and identical deposits |
| Changing a bid after seeing others | The seal binds the amount |
| Copying or replaying a commitment | `bidder` and `auction` are seeds |
| Spamming fake bids | Unrevealed bids lose the bond. It stays locked forever, because paying it to the seller would make the seller's own fake bids free |
| Stealing through permissionless calls | No instruction pays an account the caller chooses. Recipients are fixed by seeds, `has_one` or token owner checks |
| A decoy vault | `has_one: vault`. The dangerous case is an empty token account that the auction PDA really owns, and it is tested |
| Donating tokens so the vault cannot close | `settle` and `reclaim` move the whole balance, not `item_amount` |
| A frozen vault | `expire` after a grace period. The leader gets the full deposit back |
| A wallet turned into a program so it cannot be paid | `expire` pays nobody, so the seller can still reclaim. An attacking leader loses the whole deposit |
| Settling twice, or after expiry | One-way `Status` |

### Tests

`npm test` builds the program and runs 45 tests, most of them against the compiled SBF binary in LiteSVM with signature checks on. They assert exact error codes and exact lamport and token balances. One test runs 40 random auctions and compares every wallet with a separate reference model.

`npm run mutants` weakens `main.qora` one rule at a time and requires the suite to notice. It currently catches 24 of 24 ([report](reports/mutants.json)).

## Proofs

**`PROVED_SUBSET`, pure functions only.** Qora's verifier uses Z3 on the source of the four pricing functions. It does not cover instructions, accounts, CPI or bytecode.

| Function | What Z3 establishes for all `u64` inputs that meet the preconditions |
| --- | --- |
| `next_highest` | The result is the larger of the old highest and the new bid |
| `next_second` | If `second <= highest` before a bid, the new second never exceeds the new highest, and never falls |
| `clearing_price` | `reserve <= price <= highest`, and the price is exactly the second bid or the reserve |
| `refund_after` | `price + refund == deposit` |

An auction starts at `(0, 0)`, so applying `next_second` and `next_highest` together keeps `second <= highest` after every reveal. That last step is an argument about how `reveal_bid` calls them, not something Z3 checked.

The same contracts pass Qora's property and fuzz modes, which are finite tests, not proofs. They also run on-chain as executable checks.

[proofs/broken.qora](proofs/broken.qora) contains two deliberate mistakes, and `npm run prove` fails unless Z3 refutes both:

```text
next_second     amount=2, highest=1, second=0    forgets to demote the old highest bid
clearing_price  highest=1, reserve=1, second=0   ignores the reserve
```

Raw reports are in [reports/](reports/), with a [summary](reports/summary.json).

## Devnet evidence

22 successful and 16 deliberately rejected transactions, all in [evidence/devnet.json](evidence/devnet.json). Rejected ones were sent with `skipPreflight`, so each failure is on-chain with its own signature.

- Deployment: [`2Lo8BQLS…`](https://explorer.solana.com/tx/2Lo8BQLS9uZSsH1jon55K8oDgtU6Eg4XqYUtmt7NnHLqPBwKkG42Qeh59L9vL2UuffuZ57x1FGP8MZ8CAcRwCAeE?cluster=devnet)
- SHA-256 of the binary, on-chain and built: `00b855088ed291c4673bb15618d90e3c9d46db3640609e846213ac266e420686`

### Auction 1: Bola bids 0.018 SOL and pays Chidi's 0.015

Account [`2dJwUne7BcP9Gu9Ps93bAQEKf6f7W7aKQVteyUBtLwnT`](https://explorer.solana.com/address/2dJwUne7BcP9Gu9Ps93bAQEKf6f7W7aKQVteyUBtLwnT?cluster=devnet). Reserve 0.008, deposit 0.02 and bond 0.005 SOL. Dayo copied Bola's commitment and lost the bond.

| Step | Result | Transaction |
| --- | --- | --- |
| Seller creates the auction | ok | [`28o8M1sU…`](https://explorer.solana.com/tx/28o8M1sUHWpKZpDanTD2xF1QDm6qWSiABEYCehyj7ZX8yiZ7rb4kW4qUSdKT821dtrpxS23xC3ywyHf5gnZ2Yg52?cluster=devnet) |
| Bola seals a bid | ok | [`Znb9psrg…`](https://explorer.solana.com/tx/Znb9psrgXgEzJuJkAqzXAZsyeiv4EU22j9Nutk2XPJGZ1p9qk3CdtSQ3WqsAKxazKGrbvPtVzBU8o8TgJ7pLsot?cluster=devnet) |
| Chidi seals a bid | ok | [`5mXjEj91…`](https://explorer.solana.com/tx/5mXjEj91xMZrAoEdDoQkt4zGEUrVYh9p15os7cCtFnSKdwYPN9Hk2PtLNF3EWE5gFBaRJSmagUs4EAXokEk4bm44?cluster=devnet) |
| Ada seals a bid | ok | [`56tBZDRr…`](https://explorer.solana.com/tx/56tBZDRr6vL6XeeWTnzeH6KushsMn79qxmi5JeyeAQznsm9DSnmf5tJt8dC7gy6eVwGCyZjrVCQZXpmbVPV6Fnhc?cluster=devnet) |
| Dayo copies Bola's commitment | ok | [`29NRJ52c…`](https://explorer.solana.com/tx/29NRJ52cftJtoSbbdvydMJJaz15JCXCNJCTawpH2VLWC79Qr4e5gzzC7Wucf4Cd3nbntkHkDa6eNoqs34z1FvS3o?cluster=devnet) |
| Reveal during the commit phase | **rejected:** `RevealNotOpen` (1029) | [`63bsxEpu…`](https://explorer.solana.com/tx/63bsxEputdCq5MaUtWniMzHyFj2tTSN7Xh8cL7vj15fTstLdtG9kRYS32hjxRVJ7WdC5R5T8JKT3P4ywRas3WU1F?cluster=devnet) |
| Seller bids on their own auction | **rejected:** `SellerCannotBid` (1027) | [`2XipeNAa…`](https://explorer.solana.com/tx/2XipeNAaRWE9zosszG1fjRNk96Dq8UUVRcGa5ajUjJFScLs11rKogz6PAFTmEjvquDQ9mNaMZqs7x9zahDuu9mkQ?cluster=devnet) |
| Ada raises her bid after sealing it | **rejected:** `SealBroken` (1031) | [`2v9aB5xW…`](https://explorer.solana.com/tx/2v9aB5xWbmRsm5REvGx9LZFqA8xbzzBZ55yYx5GEJdDJPifbhP1V2RPt3LonqaTa8KWjBqwcaXcePEoueUk2m94r?cluster=devnet) |
| Ada reveals with the wrong salt | **rejected:** `SealBroken` (1031) | [`28UMWwca…`](https://explorer.solana.com/tx/28UMWwcaR9zYVH9HcTyZjEnremvWnL8V1p6VNMbfG6nhcK5r8GwXi2QadFPxFErbC2mrN4R5bG72SMNX4tm4aDdR?cluster=devnet) |
| Ada opens her envelope | ok | [`YmHNLdem…`](https://explorer.solana.com/tx/YmHNLdem2SxpJ5mzKHwixUwjDDmTzQ74UXaJ6uATPQwVyJgSt8tN42rcqy8JaB8myLpTroKa2Sj1sF9x45mDKcs?cluster=devnet) |
| Bola opens the envelope | ok | [`4rPNUV55…`](https://explorer.solana.com/tx/4rPNUV55VxJVKZMGQ1Gb6zrcMdEh7E84bcN7XuZEVnYYMQJHUcSbufiVwng4bYF97odbu3hYjDF5BMia2eGMZRhz?cluster=devnet) |
| Chidi opens the envelope | ok | [`nCE644rq…`](https://explorer.solana.com/tx/nCE644rqYjLMskAUwEmNxc5hmixeMgMQCN933R29YbXPnNpSNWe2HPz5wqA1wF5sakHPxmEDJbcqcFiYr74xpYb?cluster=devnet) |
| Dayo replays Bola's now public amount and salt | **rejected:** `SealBroken` (1031) | [`vQdKVQPj…`](https://explorer.solana.com/tx/vQdKVQPjVWwR9nGU28RwTq7uSyCg7EBpWLePQLW2LHPxJu4yTUdMhxBCe5hsKTaqKyuLNyhch25Qnq4p82pTm9c?cluster=devnet) |
| Settle while bids are still being revealed | **rejected:** `AuctionRunning` (1032) | [`5RiTWRLM…`](https://explorer.solana.com/tx/5RiTWRLMqf5wzBjy1814MH65QQVcJisnBDw4oeqNiLLWMFHwcGo9nWMLHnJbSBJjYYZ2X3AKRdATwtxDz1uvSv6v?cluster=devnet) |
| Bola reveals the same envelope twice | **rejected:** `IncorrectProgramId` | [`2rrMieXL…`](https://explorer.solana.com/tx/2rrMieXLS6MXWSx6KZ5tqbyNF32GaPF225PghBpoCoN1gtn9rsLYBcsCYLeN65gaV1zFQzrn1oU2nLJNAKm21joY?cluster=devnet) |
| Ada claims the prize as a loser | **rejected:** `NotLeader` (1035) | [`4HuFkDVn…`](https://explorer.solana.com/tx/4HuFkDVnrd9iCpEMguNbLfSZ2PkGLPwb9QPnN7edeePvr3uXAHyYwW38p6Cs78aeKpyDjq7YJYiy4feFRH1jCNti?cluster=devnet) |
| The prize is sent to Ada's token account | **rejected:** `WrongOwner` (1026) | [`3YYfUvuc…`](https://explorer.solana.com/tx/3YYfUvuc5koBCHBdw6ABAVdZ1uYXi2SKfYRQgdtcBbcomNwZHfAq7NQurEWNsCYaLHmUZnJKXWzKKf9RatGeHZzs?cluster=devnet) |
| The leader asks for a loser refund | **rejected:** `LeaderNotRefundable` (1036) | [`2aBDFG8V…`](https://explorer.solana.com/tx/2aBDFG8VYtNwgnKDdyTPJKKHjvBB4wq8YiqcNhHVNhWis7rdxgz7zjjQKiR6fV9ABS7bTGQ3CRsg8GxA26xB9jcx?cluster=devnet) |
| Expire before the grace period ends | **rejected:** `GraceRunning` (1033) | [`2cxKy3gc…`](https://explorer.solana.com/tx/2cxKy3gcyeMZjKTArKDK5w9gBafVFcnnP6WDAEh1MGCtfhmaRGWsGWtxeRdkzVhdtKw3D9aXsSHRJywDKzf7jxnh?cluster=devnet) |
| Seller reclaims despite a winner | **rejected:** `HasLeader` (1038) | [`3DtdAv6B…`](https://explorer.solana.com/tx/3DtdAv6BWTRycg6iLyKawi2PKaVV5paxxz9WJ2MivCGpQskiBnvMtqQod94MzatFRA5LL2KK4hNvQeALjntFwEyK?cluster=devnet) |
| Settled by a third party | ok | [`4BHqAh9u…`](https://explorer.solana.com/tx/4BHqAh9uE9BVUuAgZiVLqi7wrphSe8Ckx89JaBr8vUEgmXmutuH8gDcfk5x1ahcPQPRMRAwSQVF47kcMSXVnSNbb?cluster=devnet) |
| Settle again with a losing bid | **rejected:** `NotOpen` (1034) | [`29N99i7P…`](https://explorer.solana.com/tx/29N99i7PDYbh6TZccdnFdxc1tXFMNVAj8ELMkDTsyyFLiUENzPd9qW8dvZyjXi5UV8uypsKE2TsVu7u4xvtq6jCz?cluster=devnet) |
| Ada gets the deposit back | ok | [`27TygcKU…`](https://explorer.solana.com/tx/27TygcKU1mtgtc6cdcmccjW53VKMABrQQgWDY2SGjCkqS4x5jXBBL9W3d2bYmvgfYKQ2VgRPK8i5NLqWK769JfDx?cluster=devnet) |
| Chidi gets the deposit back | ok | [`2G5QW8fQ…`](https://explorer.solana.com/tx/2G5QW8fQXNwmJaokbXF9fCffDF6qVvjac96FT1pNDKBs123ho5fj9kZ5VLR5i1nya5DxAjG72Gr542h88kBkDGXQ?cluster=devnet) |
| Dayo forfeits the bond | ok | [`3VcKuP7D…`](https://explorer.solana.com/tx/3VcKuP7Dke4XVgd9RCPoANnY8gMrxz2XgnUAZjMkj3RdL9hcBUxqYLQh9Npho1Kc1CEncA1JSqXxRVvtp3nmF2XA?cluster=devnet) |

### Auction 2: no valid bid

Account [`7kdQTmirmC5qg9JzvyZwE1M9WJDxva8vvC8Vfbw75aXz`](https://explorer.solana.com/address/7kdQTmirmC5qg9JzvyZwE1M9WJDxva8vvC8Vfbw75aXz?cluster=devnet). Ada's bid was below the reserve and Dayo never revealed in time, so the seller took the tokens back.

| Step | Result | Transaction |
| --- | --- | --- |
| Seller creates the auction | ok | [`Ujv1FwfL…`](https://explorer.solana.com/tx/Ujv1FwfLQULyfSGy2TJXoukViqDdeRqiuNbnGrb6Lax3ZLtu5aBChjuSkPNHyyqyczeocBhZ7T6wLXEGKvUGSwc?cluster=devnet) |
| Ada seals a bid | ok | [`59orvR7U…`](https://explorer.solana.com/tx/59orvR7UJ3UKV9B2EjdB6pM4vzcb4jErhSvviZwpj6WqzgjKHdikTp5F4w4sVvbJ1nwa8uXj3tYkcPs5jR66LWoe?cluster=devnet) |
| Dayo seals a bid | ok | [`3AaEeBCR…`](https://explorer.solana.com/tx/3AaEeBCRcDnXRqwL8Joc4gdnysxPNrDfEYjqAzNUcruPuKm9qyo9E1MoEhbWhcso3H9aDa6k1wYzdgGC7aKM5YZ9?cluster=devnet) |
| Ada reveals a bid below the reserve | ok | [`2XNMW8sF…`](https://explorer.solana.com/tx/2XNMW8sFXua6Bw5J3ETLWMb5F7bD4i6GEb1i5EhPWapSGfTpmhS5UDboT95c1N3z2GMTLK7rTdkfxi7dSQWbgRvG?cluster=devnet) |
| Seller reclaims before the reveal phase ends | **rejected:** `AuctionRunning` (1032) | [`278xkQym…`](https://explorer.solana.com/tx/278xkQymRUQp9PLcA82Hu4rSJpfAiULFLCSAmSJBK3Jqk7hMxukRQnLQwkDhZ7QkpEtdcEKYhGivepiiAQPqGXeL?cluster=devnet) |
| Dayo reveals too late | **rejected:** `RevealClosed` (1030) | [`2taPFas1…`](https://explorer.solana.com/tx/2taPFas15Sbm9JPJ6t5b27LrVgD3Wt2ZTaJu9RVPXdMWM5HCFuvBqN8p4NVtxF4UeGQPAoScmkJz5JMKVNsL3aL?cluster=devnet) |
| Seller reclaims the tokens | ok | [`4LqmmbcJ…`](https://explorer.solana.com/tx/4LqmmbcJwETKcXFRR2YndKrxkAsPWyuzPzRAq64d7v7zjL73cWvfhEoUgvhCmiddTGSxBA9uQDj5WJKXPS6hUzJF?cluster=devnet) |
| Ada gets the deposit back | ok | [`5jjxvsTu…`](https://explorer.solana.com/tx/5jjxvsTuSkSRZPQPtCrj2yHEH1264yNAmNLxZm1A2x2tz3y5iaGGhhLUq8aSfmq834GneQVujgrua5TB9462mhRm?cluster=devnet) |
| Dayo forfeits the bond | ok | [`Xk6j64ys…`](https://explorer.solana.com/tx/Xk6j64ysWUYTcG8Q2m9gUqRcLXsCvLa7v8tTfkUwFTUUF6yR4wCgBVRTvrmTUBRTW7abDKPZm5otcKjU6n82FRo?cluster=devnet) |
| Seller reclaims twice | **rejected:** `NotOpen` (1034) | [`2rTYFaHH…`](https://explorer.solana.com/tx/2rTYFaHHS1QnA2RS97wtCE931ZVmKj7LYjrRPYLWAuMdeguYu6DdCyDPi14cgj6GebHZiwu3iCdfqfqwaPaEhPrc?cluster=devnet) |

Check all of it against the chain yourself, with no keys and no SOL:

```sh
npm ci && npm run devnet -- verify
```

## Setup from scratch

Linux or WSL2, with Node 24, rustup, and Python for Z3.

```sh
# Qora CLI, at the commit used here, with Rust 1.100.1
git clone https://github.com/Qorasdk/Qora && cd Qora
git checkout dfff1f8990c43aa5e6f7bba6b267710089791b9f
cargo install --path crates/qora-cli --locked && cd ..

# Solana platform-tools v1.57
mkdir platform-tools
curl -sSfL https://github.com/anza-xyz/platform-tools/releases/download/v1.57/platform-tools-linux-x86_64.tar.bz2 | tar xj -C platform-tools
rustup toolchain link solana "$PWD/platform-tools/rust"

pip install z3-solver==5.5.0.0

git clone https://github.com/webski101/yufti && cd yufti
npm ci
npm test             # check, build, VM tests
npm run prove        # Z3, property and fuzz reports
npm run mutants      # about a minute on 4 cores
npm run web          # reveal page on http://127.0.0.1:8080/web/
```

To reproduce the deployed hash exactly, build with `npm run build` and `CARGO_HOME=/root/.cargo`, as [CI](.github/workflows/ci.yml) does. The binary embeds the path of the cargo home, and [program.Cargo.lock](program.Cargo.lock) pins the Rust dependencies, because Qora otherwise picks up the newest compatible ones on a clean build.

To run your own Devnet auctions, install the Solana CLI and use `npm run devnet -- keys`, then `deploy`, then `run`. It creates throwaway keys in `.keys/`, refuses any RPC whose genesis hash is not Devnet, and never touches your own wallet.

| Path | Contents |
| --- | --- |
| [main.qora](main.qora) | The program |
| [lib/yufti.mjs](lib/yufti.mjs) | Client driven by the generated IDL |
| [tests/](tests/) | VM tests, random auctions, browser seal tests |
| [web/](web/) | Reveal page and seal tool, no dependencies and no wallet. Fonts are Funnel and Geist Mono, under the [SIL Open Font License](web/fonts/) |
| [scripts/](scripts/) | Build, proofs, mutation check, Devnet runner |

## Limitations

- Unaudited, and deployed on Devnet only. Do not use it with real funds.
- Bids become public at reveal.
- A bid cannot exceed the deposit.
- Losing the salt loses the bond.
- A seller can still bid from another wallet.
- If nobody settles before `grace_end`, the leader can take the deposit back through `expire` and `refund_loser`. Anyone can prevent that by calling `settle` in time.
- Revealing is a choice. A bidder who dislikes the bids already opened can walk away for the price of the bond, so the bond should be large enough to matter.
- If the seller controls the mint's freeze authority, they can freeze the vault to avoid a sale. The bidders are refunded.
- Forfeited bonds and the auction account's rent are locked permanently, by design.
- Classic SPL Token only, not Token-2022.
- The Devnet program is upgradeable by a throwaway key.

## License

[Apache-2.0](LICENSE)
