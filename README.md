
Commands

'''
anchor build
'''

'''
anchor test
'''

Start the local Solana validator

'''
solana-test-validator
'''

Run unit tests against local validator

'''
anchor test --skip-local-validator
'''

# deploy-to-devnet

By default, the Anchor.toml config file in an Anchor project specifies the localnet cluster.

To deploy your program to devnet, change the cluster value to Devnet.

```
anchor deploy
```

# Update the Program
Solana programs can be updated by redeploying the program to the same program ID.

```
anchor build

anchor deploy
```
