import hre, { ethers } from "hardhat";
import type { TimelockController } from "../typechain-types";
import { DeploymentManager, waitForConfirmations, logDeploymentStep } from "./utils/deployment";

/**
 * TimelockController Deployment Script (Ethereum)
 *
 * Deploys OpenZeppelin's TimelockController,
 * which is to take over the VersionController's DEFAULT_ADMIN_ROLE from the Dev Safe, and gives out its roles:
 * - Proposers: Dev Safe, TMC Safe.
 * - Cancellers: Dev Safe, ChainSecurity auditor.
 * - Executor: Dev Safe.
 * - Admin: the timelock itself only.
 * - Minimum delay: 1 day.
 *
 * Usage:
 * ```bash
 * npx hardhat run scripts/deployTimelockL1.ts --network ethereum
 * ```
 */

/** Dev Safe (2-of-4): the VersionController's admin until it hands the role over to the timelock. */
const DEV_SAFE = "0x4c894222653870C5e5a346E2c293a75DAC8d77a8";
/** TMC Safe (5-of-8). */
const TMC_SAFE = "0x8BacCcA3e83843555867b3865d7689D099406567";
/** ChainSecurity auditor, which holds AUDITOR_ROLE on the VersionController. */
const CHAINSECURITY_AUDITOR = "0xC8fa27a523B581D60A66834C111C33845cE45564";

/** Minimum delay of an operation, in seconds: 1 day. */
const MIN_DELAY = 24n * 60n * 60n;

/** Confirmations to wait for before Etherscan verification, about a minute of blocks. */
const VERIFY_CONFIRMATIONS = 5;

const ROLES = {
    DEFAULT_ADMIN_ROLE: ethers.ZeroHash,
    PROPOSER_ROLE: ethers.id("PROPOSER_ROLE"),
    CANCELLER_ROLE: ethers.id("CANCELLER_ROLE"),
    EXECUTOR_ROLE: ethers.id("EXECUTOR_ROLE")
};
type RoleName = keyof typeof ROLES;

/** Checks the deployment parameters: each address carries a valid checksum, which catches a mistyped one. */
function checkParams(): void {
    for (const address of [DEV_SAFE, TMC_SAFE, CHAINSECURITY_AUDITOR]) {
        // getAddress throws on a wrong checksum, and the comparison rejects an address without one
        if (ethers.getAddress(address) !== address) throw new Error(`${address} is not checksummed`);
    }
}

/**
 * Checks that each role is held by exactly the configured accounts, and that no other role is held. AccessControl
 * does not list role holders, so they are rebuilt from the timelock's RoleGranted and RoleRevoked events.
 */
async function checkRoles(timelock: TimelockController, fromBlock: number): Promise<void> {
    const expected: Record<RoleName, string[]> = {
        DEFAULT_ADMIN_ROLE: [await timelock.getAddress()],
        PROPOSER_ROLE: [DEV_SAFE, TMC_SAFE],
        CANCELLER_ROLE: [DEV_SAFE, CHAINSECURITY_AUDITOR],
        EXECUTOR_ROLE: [DEV_SAFE]
    };

    const granted = await timelock.queryFilter(timelock.filters.RoleGranted(), fromBlock);
    const revoked = await timelock.queryFilter(timelock.filters.RoleRevoked(), fromBlock);
    const changes = [
        ...granted.map(({ blockNumber, index, args }) => ({ blockNumber, index, args, isGrant: true })),
        ...revoked.map(({ blockNumber, index, args }) => ({ blockNumber, index, args, isGrant: false }))
    ].sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);

    const holders = new Map<string, Set<string>>();
    for (const { args, isGrant } of changes) {
        const accounts = holders.get(args.role) ?? new Set<string>();
        if (isGrant) accounts.add(args.account);
        else accounts.delete(args.account);
        holders.set(args.role, accounts);
    }

    const mismatches: string[] = [];
    for (const [name, wanted] of Object.entries(expected) as [RoleName, string[]][]) {
        const actual = [...(holders.get(ROLES[name]) ?? [])];
        if (actual.sort().join() !== [...wanted].sort().join()) {
            mismatches.push(`${name}: [${actual.join(", ")}], expected [${wanted.join(", ")}]`);
        }
        holders.delete(ROLES[name]);
    }
    for (const [role, accounts] of holders) {
        if (accounts.size > 0) mismatches.push(`unexpected role ${role}: ${[...accounts].join(", ")}`);
    }
    if (mismatches.length > 0) throw new Error(`TimelockController roles:\n   ${mismatches.join("\n   ")}`);

    for (const [name, accounts] of Object.entries(expected)) console.log(`   ${name}: ${accounts.join(", ")}`);
}

async function main() {
    checkParams();

    const [deployer] = await ethers.getSigners();
    const networkName = hre.network.name;
    const { chainId } = await ethers.provider.getNetwork();

    console.log("Deploying TimelockController with account:", deployer.address);
    console.log("Network:", networkName, "| Chain ID:", chainId.toString());
    console.log(`Minimum delay: ${MIN_DELAY.toString()} s`);
    console.log(`Proposers: Dev Safe ${DEV_SAFE}, TMC Safe ${TMC_SAFE}`);
    console.log(`Cancellers: Dev Safe ${DEV_SAFE}, ChainSecurity auditor ${CHAINSECURITY_AUDITOR}`);
    console.log(`Executor: Dev Safe ${DEV_SAFE}`);
    console.log("Admin: the timelock itself only");
    console.log("");

    // 1. Deploy. The Dev Safe is the proposer, which the constructor also makes a canceller, and the executor. The
    // TMC Safe is not passed as a proposer, since it would become a canceller too. The deployer is a temporary admin.
    logDeploymentStep(1, 4, "Deploying TimelockController...");
    const constructorArgs: [bigint, string[], string[], string] = [MIN_DELAY, [DEV_SAFE], [DEV_SAFE], deployer.address];
    const timelock = await (await ethers.getContractFactory("TimelockController")).deploy(...constructorArgs);
    const deploymentTx = timelock.deploymentTransaction();
    if (!deploymentTx) throw new Error("No deployment transaction");
    const receipt = (await waitForConfirmations(deploymentTx, 1, "TimelockController")) as { blockNumber: number };
    console.log(`   TimelockController: ${await timelock.getAddress()}`);

    const deploymentManager = new DeploymentManager(`${networkName}-timelock`, Number(chainId));
    await deploymentManager.saveDeployment("TimelockController", timelock, deploymentTx, constructorArgs);
    console.log("");

    // 2. Grant the roles the constructor did not give
    logDeploymentStep(2, 4, "Granting the remaining roles...");
    await waitForConfirmations(
        await timelock.grantRole(ROLES.PROPOSER_ROLE, TMC_SAFE),
        1,
        `PROPOSER_ROLE to TMC Safe ${TMC_SAFE}`
    );
    await waitForConfirmations(
        await timelock.grantRole(ROLES.CANCELLER_ROLE, CHAINSECURITY_AUDITOR),
        1,
        `CANCELLER_ROLE to ChainSecurity auditor ${CHAINSECURITY_AUDITOR}`
    );
    console.log("");

    // 3. Renounce the deployer's temporary admin role
    logDeploymentStep(3, 4, "Renouncing the deployer's admin role...");
    await waitForConfirmations(
        await timelock.renounceRole(ROLES.DEFAULT_ADMIN_ROLE, deployer.address),
        1,
        "DEFAULT_ADMIN_ROLE renunciation"
    );
    console.log("");

    // 4. Post-deployment check of every role holder
    logDeploymentStep(4, 4, "Checking the roles...");
    await checkRoles(timelock, receipt.blockNumber);
    deploymentManager.saveNetworkSummary({ TimelockController: await timelock.getAddress() });
    console.log("");

    // Etherscan verification. A failure is only logged: it can be retried with `npx hardhat verify`
    if (networkName === "ethereum") {
        await deploymentTx.wait(VERIFY_CONFIRMATIONS);
        await deploymentManager.verifyContract("TimelockController");
    }

    console.log("🎉 Deployment completed successfully!");
}

// Handle unhandled promise rejections
process.on("unhandledRejection", (reason, promise) => {
    console.error("Unhandled Rejection at:", promise, "reason:", reason);
    process.exit(1);
});

if (require.main === module) {
    main().catch((error: unknown) => {
        console.error("❌ Deployment failed:", error);
        process.exit(1);
    });
}

export default main;
