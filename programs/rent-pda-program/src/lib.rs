use anchor_lang::prelude::*;
use anchor_spl::token::{self, Transfer, TokenAccount}; 
use std::fmt;

declare_id!("CgeqJmLrvA2e1LUbpuHxNB8VASoU4hzq6HEtGYMdZZrR");

// --- Program Instructions ---

#[program]
pub mod rent_pda_program {
    use super::*;

    /// Instruction to create a new RentalAgreement PDA account.
    pub fn create_agreement(
        ctx: Context<CreateAgreement>,
        rent_amount: u64,
        payment_interval: i64,
        currency_type: CurrencyType,
        spl_mint_address: Option<Pubkey>,
        external_reference_id: [u8; 32], 
    ) -> Result<()> {
        let agreement = &mut ctx.accounts.rental_agreement;
        let clock = &ctx.accounts.clock;
        
        // Basic validation: If SPL Token is chosen, a mint address MUST be provided.
        if currency_type == CurrencyType::SplToken && spl_mint_address.is_none() {
            return Err(ProgramError::InvalidInstructionData.into());
        }

        // --- Initialize the RentalAgreement State ---
        agreement.landlord_key = ctx.accounts.landlord.key();
        agreement.tenant_key = ctx.accounts.tenant.key();
        agreement.rent_amount = rent_amount;
        agreement.payment_interval = payment_interval;
        agreement.currency_type = currency_type;
        agreement.spl_mint_address = spl_mint_address;
        
        agreement.external_reference_id = external_reference_id; 
        agreement.bump = ctx.bumps.rental_agreement;
        agreement.agreement_status = AgreementStatus::Active;
        
        agreement.last_payment_date = clock.unix_timestamp;
        agreement.next_payment_date = agreement.last_payment_date.checked_add(agreement.payment_interval).unwrap();

        msg!("Rental Agreement Created!");
        msg!("Landlord: {}", agreement.landlord_key);
        msg!("Tenant: {}", agreement.tenant_key);
        msg!("Rent Amount (smallest units): {}", agreement.rent_amount);
        msg!("Currency Type: {:?}", agreement.currency_type);

        Ok(())
    }

    /// Instruction for the tenant to make a rent payment.
    pub fn pay_rent(ctx: Context<PayRent>) -> Result<()> {
        let agreement = &mut ctx.accounts.rental_agreement;
        let clock = &ctx.accounts.clock;

        // 1. Status Check
        require_eq!(agreement.agreement_status, AgreementStatus::Active, ErrorCode::AgreementNotActive);

        // 2. Due Date Check
        let next_due_date = agreement.last_payment_date.checked_add(agreement.payment_interval).unwrap();
        
        require_gte!(
            clock.unix_timestamp, 
            next_due_date, 
            ErrorCode::RentNotDue
        );
        
        // 3. Payment Execution (Conditional Logic)
        match agreement.currency_type {
            CurrencyType::NativeSol => {
                // Native SOL Transfer CPI
                anchor_lang::solana_program::program::invoke(
                    &anchor_lang::solana_program::system_instruction::transfer(
                        ctx.accounts.tenant.key,
                        ctx.accounts.landlord.key,
                        agreement.rent_amount,
                    ),
                    &[
                        ctx.accounts.tenant.to_account_info(),
                        ctx.accounts.landlord.to_account_info(),
                        ctx.accounts.system_program.to_account_info(),
                    ],
                )?;
                msg!("Rent payment of {} lamports successful!", agreement.rent_amount);
            }
            
            CurrencyType::SplToken => {
                // SPL Token Transfer CPI
                
                // CRITICAL: Must validate required token accounts for SPL
                let rent_payer_token_account = ctx.accounts.rent_payer_token_account
                    .as_ref().ok_or(ErrorCode::MissingSplAccount)?
                    .to_account_info();
                    
                let rent_receiver_token_account_info = ctx.accounts.rent_receiver_token_account
                    .as_ref().ok_or(ErrorCode::MissingSplAccount)?
                    .to_account_info();

                let token_program = ctx.accounts.token_program
                    .as_ref().ok_or(ErrorCode::MissingSplAccount)?
                    .to_account_info();

                // ------------------------------------------------------------------
                // FIX: Use a local scope to force the borrow from try_borrow_data() to end.
                let receiver_ata;
                {
                    let receiver_data = rent_receiver_token_account_info.try_borrow_data()?;
                    receiver_ata = TokenAccount::try_deserialize(&mut &receiver_data[..])?;
                    // receiver_data is dropped here, releasing the borrow lock.
                }
                // ------------------------------------------------------------------
                
                // Validate the payer and receiver token account owners
                require_keys_eq!(*rent_payer_token_account.owner, token::ID, ErrorCode::InvalidTokenAccount);
                require_keys_eq!(*rent_receiver_token_account_info.owner, token::ID, ErrorCode::InvalidTokenAccount);
                
                // Ensure the receiver account's mint matches the agreement's mint
                let expected_mint = agreement.spl_mint_address.ok_or(ErrorCode::MissingSplAccount)?;
                // Check the mint field of the inner TokenAccount struct
                require_keys_eq!(receiver_ata.mint, expected_mint, ErrorCode::CurrencyMismatch);


                // Token Transfer CPI
                let cpi_accounts = Transfer {
                    from: rent_payer_token_account,
                    // Clone the AccountInfo for the CPI struct's ownership
                    to: rent_receiver_token_account_info.clone(), 
                    // Tenant's main wallet must be the authority/owner of the rent_payer_token_account (ATA)
                    authority: ctx.accounts.tenant.to_account_info(), 
                };
                let cpi_program = token_program;
                let cpi_ctx = CpiContext::new(cpi_program, cpi_accounts);
                
                // Perform the transfer
                token::transfer(cpi_ctx, agreement.rent_amount)?;

                msg!("Rent payment of {} tokens successful!", agreement.rent_amount);
            }
        }

        // 4. State Update
        agreement.last_payment_date = clock.unix_timestamp;
        agreement.next_payment_date = agreement.last_payment_date.checked_add(agreement.payment_interval).unwrap();

        Ok(())
    }
}

// --- Instruction Contexts ---

#[derive(Accounts)]
pub struct CreateAgreement<'info> {
    #[account(
        init,
        seeds = [b"rental", landlord.key().as_ref(), tenant.key().as_ref()],
        bump, 
        payer = landlord,
        space = 8 + RentalAgreement::INIT_SPACE
    )]
    pub rental_agreement: Account<'info, RentalAgreement>,
    
    #[account(mut)]
    pub landlord: Signer<'info>, 
    
    /// CHECK: Tenant is validated by being part of the PDA seed, no signature is required here.
    pub tenant: AccountInfo<'info>, 
    pub system_program: Program<'info, System>,
    pub clock: Sysvar<'info, Clock>, 
}

#[derive(Accounts)]
pub struct PayRent<'info> {
    // Agreement must be mutable to update timestamps
    #[account(
        mut,
        // Constraints ensure the caller matches the PDA data
        constraint = rental_agreement.tenant_key == tenant.key() @ ErrorCode::InvalidTenant, 
        constraint = rental_agreement.landlord_key == landlord.key() @ ErrorCode::InvalidLandlord,
        seeds = [b"rental", landlord.key().as_ref(), tenant.key().as_ref()],
        bump = rental_agreement.bump
    )]
    pub rental_agreement: Account<'info, RentalAgreement>,

    // Tenant must be a signer (to authorize SOL transfer or SPL transfer) and mutable (for SOL transfer fees).
    #[account(mut)]
    pub tenant: Signer<'info>,

    // Landlord is the rent receiver.
    /// CHECK: The landlord is validated by the explicit constraint check against rental_agreement.landlord_key.
    #[account(mut)]
    pub landlord: AccountInfo<'info>,

    // Conditional SPL Accounts: Required ONLY if currency_type is SplToken.
    // They are passed as an Option because they are not needed for Native SOL.
    #[account(mut)]
    /// CHECK: Only required for SPL payments, validated by logic below
    pub rent_payer_token_account: Option<AccountInfo<'info>>,
    
    #[account(mut)]
    /// CHECK: Only required for SPL payments, validated by logic below
    pub rent_receiver_token_account: Option<AccountInfo<'info>>,
    
    /// CHECK: Only required for SPL payments, validated by logic below
    pub token_program: Option<AccountInfo<'info>>,


    // System Accounts
    pub system_program: Program<'info, System>,
    pub clock: Sysvar<'info, Clock>,
}


// --- State Accounts (The Data) ---

/// Core contract state defining the terms and payment status.
#[account]
#[derive(InitSpace)]
pub struct RentalAgreement {
    pub landlord_key: Pubkey,
    pub tenant_key: Pubkey,
    pub rent_amount: u64,
    pub payment_interval: i64,
    pub last_payment_date: i64,
    pub next_payment_date: i64,
    pub external_reference_id: [u8; 32],
    pub currency_type: CurrencyType,
    pub spl_mint_address: Option<Pubkey>,
    pub agreement_status: AgreementStatus,
    pub bump: u8,
}

// --- Enums and Errors ---

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum CurrencyType {
    NativeSol,
    SplToken,
}

impl fmt::Display for CurrencyType {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{:?}", self)
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum AgreementStatus {
    Active,
    CancelledByLandlord,
    CancelledByTenant,
}

impl fmt::Display for AgreementStatus {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{:?}", self)
    }
}


#[error_code]
pub enum ErrorCode {
    #[msg("Rent is not due yet. Please wait until the payment interval has passed.")]
    RentNotDue,
    #[msg("The rental agreement is not active. Payment cannot be processed.")]
    AgreementNotActive,
    #[msg("Currency mismatch. The currency type in the agreement does not match the expected mint/SOL.")]
    CurrencyMismatch,
    #[msg("The tenant key provided does not match the key on the rental agreement.")]
    InvalidTenant,
    #[msg("The landlord key provided does not match the key on the rental agreement.")]
    InvalidLandlord,
    #[msg("One or more required SPL Token accounts are missing for an SPL Token payment.")]
    MissingSplAccount,
    #[msg("The provided token account is invalid or not owned by the SPL Token program.")]
    InvalidTokenAccount,
}