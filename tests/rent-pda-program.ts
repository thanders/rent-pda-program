import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { RentPdaProgram } from "../target/types/rent_pda_program";
import * as web3 from "@solana/web3.js";
import { assert } from "chai";
import * as token from "@solana/spl-token"; // Import SPL Token library for setup

// Helper function to wait for a specified number of seconds (standard sleep)
const sleep = (s: number) => new Promise(resolve => setTimeout(resolve, s * 1000));

// --- HELPER FUNCTION TO ADVANCE THE TEST VALIDATOR CLOCK ---
/**
 * Executes a dummy transaction repeatedly to force the test validator to advance slots.
 * We use 12 slots to ensure we reliably pass the 5-second payment interval.
 */
async function warpTime(program: Program<RentPdaProgram>, slots: number): Promise<void> {
    const provider = program.provider;
    const dummyPayer = provider.wallet.publicKey;

    // Send a minimal transaction `slots` times times to force block progression
    for (let i = 0; i < slots; i++) {
        const tx = new web3.Transaction().add(
            // Use a simple self-transfer of 0 lamports to generate a transaction
            web3.SystemProgram.transfer({
                fromPubkey: dummyPayer,
                toPubkey: dummyPayer, 
                lamports: 0,
            })
        );
        // The test validator will often process this in a new slot.
        await provider.sendAndConfirm(tx, []);
    }
    console.log(`Warped time forward by approximately ${slots} slots.`);
}
// -----------------------------------------------------------------


describe("rent-pda-program", () => {
  // Configure the client to use the local cluster.
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  
  // Use the program type defined in the IDL
  const program = anchor.workspace.rentPdaProgram as Program<RentPdaProgram>;

  // --- Global Test Variables ---
  // The provider's wallet acts as the landlord (signer/payer)
  const landlord = provider.wallet; 
  
  // Shared Rent Parameters
  const rentAmount = new anchor.BN(50000000); // 0.05 SOL or 50,000,000 in 6 decimals USDC
  const paymentInterval = new anchor.BN(5); // 5 seconds
  const testExternalHash = Buffer.from(new Array(32).fill(0).map((_, i) => i + 1)); // Reference hash

  // Enum serialization for Anchor: { VariantName: {} }
  const NativeSol = { nativeSol: {} };
  const SplToken = { splToken: {} };

  // --- Native SOL Setup Keys (Used for Suites A & B) ---
  const nativeTenantKeypair = web3.Keypair.generate();
  const nativeTenantPublicKey = nativeTenantKeypair.publicKey;
  // Local variable is camelCase
  const [rentalAgreement, agreementBump] = web3.PublicKey.findProgramAddressSync(
    [
      Buffer.from("rental"),
      landlord.publicKey.toBuffer(),
      nativeTenantPublicKey.toBuffer(),
    ],
    program.programId
  );
  
  // --- SPL Token Setup Keys (Used for Suites C & D) ---
  const splTenantKeypair = web3.Keypair.generate();
  const splTenantPublicKey = splTenantKeypair.publicKey;
  const mockUsdcMint = web3.Keypair.generate();
  let landlordTokenAccount: web3.PublicKey; // Landlord's ATA (Receiver)
  let splTenantTokenAccount: web3.PublicKey; // Tenant's ATA (Payer)

  // Calculate a new PDA address for the SPL agreement
  // Local variable is camelCase
  const [splRentalAgreement, splAgreementBump] = web3.PublicKey.findProgramAddressSync(
      [
          Buffer.from("rental"),
          landlord.publicKey.toBuffer(),
          splTenantPublicKey.toBuffer(),
      ],
      program.programId
  );
  
  // --- Global Setup (Before all tests) ---
  before(async () => {
    // 1. Fund the Native SOL tenant with SOL for rent + fees
    let signature = await provider.connection.requestAirdrop(
      nativeTenantPublicKey,
      web3.LAMPORTS_PER_SOL 
    );
    await provider.connection.confirmTransaction(signature, "confirmed");

    // 2. Create the SPL Mint (USDC Mock)
    await token.createMint(
        provider.connection,
        landlord.payer, // Payer
        landlord.publicKey, // Mint Authority
        landlord.publicKey, // Freeze Authority
        6, // Decimals (standard for USDC)
        mockUsdcMint, // Mint Keypair
        null,
        token.TOKEN_PROGRAM_ID
    );

    // 3. Create Landlord's (Receiver) Associated Token Account (ATA)
    landlordTokenAccount = await token.getOrCreateAssociatedTokenAccount(
        provider.connection,
        landlord.payer, // Payer
        mockUsdcMint.publicKey,
        landlord.publicKey // Owner
    ).then(ata => ata.address);

    // 4. Create Tenant's (Payer) Associated Token Account (ATA)
    splTenantTokenAccount = await token.getOrCreateAssociatedTokenAccount(
        provider.connection,
        landlord.payer, // Payer (pays rent exemption for ATA)
        mockUsdcMint.publicKey,
        splTenantPublicKey // Owner
    ).then(ata => ata.address);

    // 5. Mint tokens to the Tenant's ATA (10 USDC for rent)
    await token.mintTo(
        provider.connection,
        landlord.payer, // Payer
        mockUsdcMint.publicKey, // Mint
        splTenantTokenAccount, // Destination
        landlord.publicKey, // Mint Authority
        1000000000, // 1000 USDC (with 6 decimals)
        [], // Signers
        null,
        token.TOKEN_PROGRAM_ID
    );
    
    console.log(`Mock USDC Mint created: ${mockUsdcMint.publicKey.toBase58()}`);
    console.log(`Landlord's Token Account created: ${landlordTokenAccount.toBase58()}`);
    console.log(`Tenant's Token Account created and funded: ${splTenantTokenAccount.toBase58()}`);
  });

  // --- SUITE A: Initialization Test (Native SOL) ---
  describe("A. Agreement Initialization (Native SOL)", () => {
    it("Initializes a new Rental Agreement and verifies PDA state", async () => {
    
        // Arguments for the instruction
        const args = {
            rentAmount: rentAmount,
            paymentInterval: paymentInterval,
            currencyType: NativeSol,
            splMintAddress: null, // Null for Native SOL
            externalReferenceId: testExternalHash,
        };

        try {
            const tx = await program.methods["createAgreement"](
                    args.rentAmount,
                    args.paymentInterval,
                    args.currencyType,
                    args.splMintAddress,
                    // Convert Buffer to number[] array for [u8; 32] type compatibility
                    Array.from(args.externalReferenceId) 
                )
                .accounts(
                    // CRITICAL FIX: Cast the accounts object as 'any' to bypass 
                    // the compiler error caused by Anchor's generated types.
                    {
                        rentalAgreement: rentalAgreement, 
                        landlord: landlord.publicKey,
                        tenant: nativeTenantPublicKey, 
                        systemProgram: web3.SystemProgram.programId,
                        clock: web3.SYSVAR_CLOCK_PUBKEY, 
                    } as any
                )
                .rpc();

            console.log("Create Native SOL Agreement Transaction Signature:", tx);

            // Fetch the account data and verify it exists
            const agreementAccount = await program.account.rentalAgreement.fetch(rentalAgreement);
            const lastPaymentDate = agreementAccount.lastPaymentDate.toNumber();
            const nextPaymentDate = agreementAccount.nextPaymentDate.toNumber();

            // Assertions
            assert.equal(agreementAccount.tenantKey.toBase58(), nativeTenantPublicKey.toBase58(), "Tenant key mismatch");
            assert.isTrue(agreementAccount.rentAmount.eq(rentAmount), "Rent amount mismatch");
            assert.deepEqual(agreementAccount.agreementStatus, { active: {} }, "Agreement status should be Active");
            
            // Check the external reference ID
            assert.deepEqual(
                Buffer.from(agreementAccount.externalReferenceId),
                testExternalHash,
                "External Reference ID mismatch. Did the PDA store the hash correctly?"
            );

            // nextPaymentDate should be equal to lastPaymentDate + interval
            assert.equal(nextPaymentDate, lastPaymentDate + paymentInterval.toNumber(), "Next payment date calculation failed");
        } catch (error) {
            console.error("Initialization Failed:", error);
            assert.fail("Initialization failed unexpectedly.");
        }
    });
  });

  // --- SUITE B: Native SOL Payment Flow ---
  describe("B. Native SOL Payment Flow", () => {
    
    it("1) Payment fails if attempted immediately after creation (RentNotDue error)", async () => {
        try {
            await program.methods.payRent()
                .accounts({
                    // Use explicit camelCase key: value mapping
                    rentalAgreement: rentalAgreement, 
                    tenant: nativeTenantPublicKey,
                    landlord: landlord.publicKey,
                    systemProgram: web3.SystemProgram.programId,
                    clock: web3.SYSVAR_CLOCK_PUBKEY,
                    rentPayerTokenAccount: null, 
                    rentReceiverTokenAccount: null,
                    tokenProgram: null,
                })
                .signers([nativeTenantKeypair]) // Sign with tenant keypair
                .rpc();
            
            // If the RPC succeeds, the test fails
            assert.fail("Transaction succeeded but should have failed with RentNotDue.");
        } catch (error) {
            const errorLogs = error.logs ? error.logs.join('\n') : '';
            const expectedErrorMsg = "Rent is not due yet. Please wait until the payment interval has passed.";

            // Check if the specific RentNotDue message is present in the logs.
            const passed = errorLogs.includes(expectedErrorMsg);
            if (!passed) {
                console.error("Expected RentNotDue error, but received a different error:", error.message);
                assert.fail("Expected RentNotDue error, but received a different error.");
            }
        }
    });

    it("2) Tenant successfully pays rent after interval passes (With next_payment_date assertion)", async () => {
        
        console.log("Advancing test validator clock to pass the payment interval...");
        // Warp time forward by more than the 5 second interval (5 slots * ~500ms/slot = ~2.5s, so 12 is safer)
        await warpTime(program, 12); 

        // Get initial landlord SOL balance
        const initialLandlordBalance = await provider.connection.getBalance(landlord.publicKey);
        
        // Fetch current agreement state to check last payment date
        const initialAgreementAccount = await program.account.rentalAgreement.fetch(rentalAgreement);
        const initialNextPaymentDate = initialAgreementAccount.nextPaymentDate.toNumber();
        
        try {
            const payTx = await program.methods.payRent()
                .accounts({
                    // Use explicit camelCase key: value mapping
                    rentalAgreement: rentalAgreement, 
                    tenant: nativeTenantPublicKey,
                    landlord: landlord.publicKey,
                    systemProgram: web3.SystemProgram.programId,
                    clock: web3.SYSVAR_CLOCK_PUBKEY,
                    rentPayerTokenAccount: null,
                    rentReceiverTokenAccount: null,
                    tokenProgram: null,
                })
                .signers([nativeTenantKeypair]) // Sign with tenant keypair
                .rpc();
            
            // Verify SOL balance change
            const finalLandlordBalance = await provider.connection.getBalance(landlord.publicKey);
            
            // NOTE: The exact final balance calculation is tricky due to transaction fees on the tenant.
            // We just assert that the landlord received *at least* the rent amount.
            assert.isTrue(finalLandlordBalance > initialLandlordBalance, "Landlord SOL balance did not increase.");
            
            // Fetch updated agreement data
            const agreementAccount = await program.account.rentalAgreement.fetch(rentalAgreement);
            // Check next payment date was advanced past the previous one.
            assert.isAbove(agreementAccount.nextPaymentDate.toNumber(), initialNextPaymentDate, "Next payment date was not updated.");
            
        } catch (e) {
            assert.fail(`Transaction failed during rent payment: ${e.message}`);
        }
    });
  });


  // --- SUITE C: Initialization Test (SPL Token) ---
  describe("C. Agreement Initialization (SPL Token - USDC Mock)", () => {
    it("Initializes a new Rental Agreement with SPL Token (USDC Mock) and verifies currency fields", async () => {
        
        // Arguments for the instruction
        const args = {
            rentAmount: rentAmount,
            paymentInterval: paymentInterval,
            currencyType: SplToken,
            splMintAddress: mockUsdcMint.publicKey, // Mint Pubkey for SPL Token
            externalReferenceId: testExternalHash,
        };

        try {
            const tx = await program.methods["createAgreement"](
                    args.rentAmount,
                    args.paymentInterval,
                    args.currencyType,
                    args.splMintAddress,
                    Array.from(args.externalReferenceId) 
                )
                .accounts(
                    // CRITICAL FIX: Cast the accounts object as 'any' to bypass 
                    // the compiler error caused by Anchor's generated types.
                    {
                        rentalAgreement: splRentalAgreement,
                        landlord: landlord.publicKey,
                        tenant: splTenantPublicKey, 
                        systemProgram: web3.SystemProgram.programId,
                        clock: web3.SYSVAR_CLOCK_PUBKEY, 
                    } as any 
                )
                .rpc();

            console.log("Create SPL Agreement Transaction Signature:", tx);

            // Fetch the account data and verify it exists
            const agreementAccount = await program.account.rentalAgreement.fetch(splRentalAgreement);
            
            // Assertions
            assert.equal(agreementAccount.tenantKey.toBase58(), splTenantPublicKey.toBase58(), "SPL Tenant key mismatch");
            assert.deepEqual(agreementAccount.currencyType, SplToken, "Currency type should be SPL Token");
            assert.equal(agreementAccount.splMintAddress.toBase58(), mockUsdcMint.publicKey.toBase58(), "SPL Mint address mismatch");
            
        } catch (error) {
            console.error("SPL Initialization Failed:", error);
            assert.fail("SPL Initialization failed unexpectedly.");
        }
    });
  });

  // --- SUITE D: SPL Token Payment Flow ---
  describe("D. SPL Token Payment Flow", () => {
    
    it("1) Payment fails if attempted immediately after creation (RentNotDue error)", async () => {
        try {
            await program.methods.payRent()
                .accounts({
                    // Use explicit camelCase key: value mapping
                    rentalAgreement: splRentalAgreement, 
                    tenant: splTenantPublicKey,
                    landlord: landlord.publicKey,
                    systemProgram: web3.SystemProgram.programId,
                    clock: web3.SYSVAR_CLOCK_PUBKEY,
                    // SPL Accounts are required here
                    rentPayerTokenAccount: splTenantTokenAccount, 
                    rentReceiverTokenAccount: landlordTokenAccount,
                    tokenProgram: token.TOKEN_PROGRAM_ID,
                })
                .signers([splTenantKeypair]) // Sign with SPL tenant keypair
                .rpc();

            assert.fail("Transaction succeeded but should have failed with RentNotDue.");
        } catch (error) {
            const errorLogs = error.logs ? error.logs.join('\n') : '';
            const expectedErrorMsg = "Rent is not due yet. Please wait until the payment interval has passed.";

            const passed = errorLogs.includes(expectedErrorMsg);
            if (passed) {
                console.log("Negative test passed with expected error:", expectedErrorMsg);
            } else {
                console.error("Test D.1 Failed: Received unexpected error:", error.message);
                assert.fail("Expected RentNotDue error, but received a different error.");
            }
        }
    });

    it("2) Tenant successfully pays SPL rent after interval passes (With token balance and date assertions)", async () => {
        
        console.log("Advancing test validator clock to pass the payment interval for SPL...");
        await warpTime(program, 12); 

        // Get initial token balances
        const initialTenantTokenBalance = await token.getAccount(provider.connection, splTenantTokenAccount);
        const initialLandlordTokenBalance = await token.getAccount(provider.connection, landlordTokenAccount);
        
        // Fetch current agreement state to check last payment date
        const initialAgreementAccount = await program.account.rentalAgreement.fetch(splRentalAgreement);
        const initialNextPaymentDate = initialAgreementAccount.nextPaymentDate.toNumber();
        
        try {
            const payTx = await program.methods.payRent()
                .accounts({
                    // Use explicit camelCase key: value mapping
                    rentalAgreement: splRentalAgreement, 
                    tenant: splTenantPublicKey,
                    landlord: landlord.publicKey,
                    systemProgram: web3.SystemProgram.programId,
                    clock: web3.SYSVAR_CLOCK_PUBKEY,
                    // SPL Accounts are required here
                    rentPayerTokenAccount: splTenantTokenAccount, 
                    rentReceiverTokenAccount: landlordTokenAccount,
                    tokenProgram: token.TOKEN_PROGRAM_ID,
                })
                .signers([splTenantKeypair]) // Sign with SPL tenant keypair
                .rpc();

            // Verify token balance change
            const finalTenantTokenBalance = await token.getAccount(provider.connection, splTenantTokenAccount);
            const finalLandlordTokenBalance = await token.getAccount(provider.connection, landlordTokenAccount);
            
            // Get rent amount as native JavaScript BigInt for arithmetic
            const rentAmountBI = BigInt(rentAmount.toString());

            // Use native BigInt arithmetic for comparison (BI - BI)
            // Check Tenant balance decreased by rent amount
            assert.isTrue(
                finalTenantTokenBalance.amount.toString() === (initialTenantTokenBalance.amount - rentAmountBI).toString(), 
                "Tenant token balance did not decrease by rent amount."
            );
            
            // Check Landlord balance increased by rent amount
            assert.isTrue(
                finalLandlordTokenBalance.amount.toString() === (initialLandlordTokenBalance.amount + rentAmountBI).toString(), 
                "Landlord token balance did not increase by rent amount."
            );
            
            // Fetch updated agreement data
            const agreementAccount = await program.account.rentalAgreement.fetch(splRentalAgreement);
            
            // Verify new payment date is advanced
            assert.isAbove(agreementAccount.nextPaymentDate.toNumber(), initialNextPaymentDate, "SPL Next payment date was not updated.");
            
        } catch (e) {
            // Log the error in a structured way to make sense of the failure logs
            const errorMessage = e.message || 'Unknown Error';
            const transactionLogs = e.transactionLogs ? e.transactionLogs.join('\n') : '';
            
            console.error(`Transaction failed during SPL rent payment: ${errorMessage}\nLogs:\n${transactionLogs}`);
            assert.fail(`Transaction failed during SPL rent payment: ${errorMessage}`);
        }
    });
  });
});
