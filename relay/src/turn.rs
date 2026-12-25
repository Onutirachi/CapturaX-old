//! Acesso temporário ao TURN (coturn com `use-auth-secret`), entregue a quem abre uma live no ar.
//! O vídeo só passa por ele quando a conexão direta falha (ex.: CGNAT de quem assiste).
//!
//! `CAPTURAX_TURN_HOST` (nome ou IP público) e `CAPTURAX_TURN_SECRET` (o mesmo do coturn). Sem os
//! dois, fica tudo como antes: só conexão direta.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha1::Sha1;

/// Precisa cobrir uma live inteira: vencido, o coturn não renova a conexão.
const VALID_FOR: Duration = Duration::from_secs(12 * 3600);

pub struct Turn {
    host: String,
    secret: String,
}

impl Turn {
    pub fn from_env() -> Option<Self> {
        let var = |name| std::env::var(name).ok().filter(|v| !v.is_empty());
        Some(Self { host: var("CAPTURAX_TURN_HOST")?, secret: var("CAPTURAX_TURN_SECRET")? })
    }

    /// Um `RTCIceServer` para este espectador.
    pub fn ice_server(&self, peer: u64) -> Value {
        let expires = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default() + VALID_FOR;
        let username = format!("{}:{peer}", expires.as_secs());
        let host = &self.host;
        json!({
            "urls": [format!("turn:{host}:3478?transport=udp"), format!("turn:{host}:3478?transport=tcp")],
            "credential": self.sign(&username),
            "username": username,
        })
    }

    fn sign(&self, username: &str) -> String {
        let mut mac = Hmac::<Sha1>::new_from_slice(self.secret.as_bytes()).expect("any key size");
        mac.update(username.as_bytes());
        STANDARD.encode(mac.finalize().into_bytes())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn hmac_sha1_known_vector() {
        let turn = super::Turn { host: "x".into(), secret: "Jefe".into() };
        // RFC 2202, caso 2: effcdf6ae5eb2fa2d27416d5f184df9c259a7c79
        assert_eq!(turn.sign("what do ya want for nothing?"), "7/zfauXrL6LSdBbV8YTfnCWafHk=");
    }
}
