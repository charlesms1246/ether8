# AI usage

Ether8 was built with Claude Code (Anthropic).

## Who did what

**People.** The user made the decisions: the product direction, the sponsor tracks, which designs to accept, when to deploy or redeploy on Sepolia, key custody, and what to disclose publicly. Every outward-facing step (pushing code, deploying the site, redeploying contracts, opening upstream pull requests) waited for the user's approval.

**AI.** Claude Code sessions wrote and reviewed the code: the Solidity contracts and deployment scripts, the TypeScript packages (gateway, indexer, agents, SDK, watcher, replayer), the website, the Lean 4 models and proofs, and the tests. They also ran the Sepolia deployments and the live test runs, and drafted these documents.

## How the work was organised

- A lead session coordinated the work. It assigned tasks to developer sessions and a tester session, each in its own git worktree, and used subagents for focused jobs.
- A written rule set governed the repository: commit size limits, no keys in files, read-only external repositories, live chain data only in the demo, and labelled evidence.
- Every change had an independent review by the tester session before it was committed. Review findings were fixed and reviewed again.
- Each milestone ended with an audit and an optimisation pass, with exit criteria checked against the chain.

## How claims were checked

- **Tests.** Foundry unit, invariant and Sepolia-fork tests for the contracts; Node test suites for each package; fork tests that run the SDK, gateway and watcher against a copy of Sepolia.
- **Proofs.** Lean 4 models of routing, escrow, record linking and ENSIP-28 verification, with no `sorry`. Test vectors exported from Lean are checked by the Solidity and TypeScript code.
- **Live evidence.** Claims marked live in the README were run on Sepolia, and the transaction hashes are listed there. Claims marked fork-only were not run live.
- Where a reviewer measured a problem (for example, a steering strategy that paid), the design was changed and the measurement repeated.

AI made mistakes during the build, and review caught many of them. Some limits remain; the README lists them.
