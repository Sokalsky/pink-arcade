# Bugger Bridge self-play training

The bots' card play comes from a small neural network trained on games the
bots play against each other. This folder is everything needed to keep
training it. Nothing here runs on the live server; the server only loads the
finished model file, `server/bugger/nn/bb-play-model.json`.

## The loop

1. **Generate** games with the current best model and record every card
   decision along with how the round turned out:

   ```
   node scripts/bb-selfplay/generate.mjs --games 2500 --keep 0.3 --bid search --bidbudget 2000 \
     --policy model:server/bugger/nn/bb-play-model.json,model:server/bugger/nn/bb-play-model.json,model:server/bugger/nn/bb-play-model.json,rules \
     --out data/gen4 --seed 71
   ```

   Run a few copies with different `--seed`s in parallel (one per CPU core).
   `--policy rules` alone gives a first batch from the hand-written bots.

2. **Train** a new model, starting from the current one, on the newest data
   plus the previous round's:

   ```
   python3 scripts/bb-selfplay/train.py --data data/gen4 --data data/gen4 --data data/gen3 \
     --init server/bugger/nn/bb-play-model.json --lr 5e-4 --epochs 5 \
     --out data/model_g4.json --version gen4
   ```

   Needs only NumPy.

3. **Test** it against the current model before replacing it:

   ```
   node scripts/bb-selfplay/evaluate.mjs --a model:data/model_g4.json \
     --b model:server/bugger/nn/bb-play-model.json --bid search --bidbudget 4000 --games 500
   ```

   Run two copies with different `--seed`s (~20 min each). Only copy it over
   `server/bugger/nn/bb-play-model.json` if it wins clearly. To check it against the simulation bot exactly as the server
   runs it (slow): `--b live --bid search --bidbudget 20000 --budget 20000`.

`data/` is git-ignored; the generated files are large.

## History

| Model | Trained on | Result |
|---|---|---|
| gen0 | 80k games of the rule-based bots | beat rule bots: won 39% vs 11% of games |
| gen1 | + 16k games of gen0 | beat gen0: 28% vs 22% |
| gen2 | + 14k games of gen1 | beat gen1: 28% vs 22%; vs the simulation bot as the server runs it: tie (63.5% vs 62.9% bids hit, 200 games), at well under 1ms per move instead of ~130ms |
| gen3 | + 5k games of gen2 using the live (simulation) bidding | beat gen2 with live bidding: won 26.3% vs 23.7% of games, 63.6% vs 62.7% bids hit (1,000 games) |

## Notes

From gen3 on, generate practice games with the live bots' bidding
(`--bid search --bidbudget 2000`); that made the practice situations match
real games and is what pushed gen3 ahead. It is slower (~1.4s per game).

## Turning it off

Set `BB_PLAY_MODEL=off` on the server and bots go back to the simulation
search. They also use the search automatically at 3-player tables, or if the
model file is missing.
