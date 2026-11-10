// Fixed-width experimental policy. Public nonce must be checked and consumed
// by the verifier; the circuit itself cannot enforce freshness.
fn main(
    maximum: u32,
    allowed_destination: [u8; 32],
    salt: [u8; 32],
    amount: pub u32,
    destination: pub [u8; 32],
    nonce: pub [u8; 32],
    policy_commitment: pub [u8; 32],
    transaction_commitment: pub [u8; 32],
) {
    let mut policy_bytes: [u8; 68] = [0; 68];
    let mut transaction_bytes: [u8; 68] = [0; 68];
    for i in 0..4 {
        policy_bytes[i] = ((maximum >> (8 * (3 - i))) & 255) as u8;
        transaction_bytes[i] = ((amount >> (8 * (3 - i))) & 255) as u8;
    }
    for i in 0..32 {
        policy_bytes[4 + i] = allowed_destination[i];
        policy_bytes[36 + i] = salt[i];
        transaction_bytes[4 + i] = destination[i];
        transaction_bytes[36 + i] = nonce[i];
        assert(destination[i] == allowed_destination[i]);
    }
    assert(amount <= maximum);
    assert(std::hash::blake2s(policy_bytes) == policy_commitment);
    assert(std::hash::blake2s(transaction_bytes) == transaction_commitment);
}
