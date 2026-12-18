// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/**
 * Brings OpenZeppelin's TimelockController into the build so that Hardhat and Foundry produce its artifact.
 * It is deployed as the admin of the VersionController by scripts/deployTimelockL1.ts.
 */
// solhint-disable-next-line no-unused-import
import { TimelockController } from "@openzeppelin/contracts/governance/TimelockController.sol";
