// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// The eligibility hook lives in the auction's fork and needs its compiler version. Importing it
// here is what makes Foundry build it, so the scripts can deploy it from its artifact.
import {EligibilityHook} from "@cca-eligibility/periphery/validationHooks/EligibilityHook.sol";
