//! API-key storage. Desktop builds use the OS credential store (macOS Keychain, Windows Credential
//! Manager, Linux Secret Service); tests and mobile shells use an in-memory store, so the test suite
//! never triggers a Keychain access prompt.

use std::{collections::HashMap, sync::Mutex};

/// Keychain service name. Distinct from the AppKit prototype's `local.inkboard.api-key` so the two
/// apps never fight over (or prompt for) each other's items.
pub const KEYCHAIN_SERVICE: &str = "local.inkboard.crossplatform.api-key";

pub trait SecretStore: Send + Sync {
    fn get(&self, account: &str) -> Result<Option<String>, String>;
    fn set(&self, account: &str, secret: &str) -> Result<(), String>;
    /// Removing a missing item is not an error.
    fn delete(&self, account: &str) -> Result<(), String>;
}

fn check_account(account: &str) -> Result<(), String> {
    if account.trim().is_empty() {
        Err("钥匙串账户名不能为空".into())
    } else {
        Ok(())
    }
}

/// OS credential store via `keyring` (service [`KEYCHAIN_SERVICE`], one entry per account).
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
pub struct OsKeychainStore;

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
impl OsKeychainStore {
    fn entry(account: &str) -> Result<keyring::Entry, String> {
        check_account(account)?;
        keyring::Entry::new(KEYCHAIN_SERVICE, account).map_err(|e| format!("无法访问钥匙串：{e}"))
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
impl SecretStore for OsKeychainStore {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        match Self::entry(account)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("读取钥匙串失败：{e}")),
        }
    }
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        if secret.is_empty() {
            return self.delete(account);
        }
        Self::entry(account)?
            .set_password(secret)
            .map_err(|e| format!("写入钥匙串失败：{e}"))
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        match Self::entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("删除钥匙串项失败：{e}")),
        }
    }
}

/// Process-local store (tests, and platforms without a credential store in the contract).
#[derive(Default)]
pub struct MemorySecretStore {
    items: Mutex<HashMap<String, String>>,
}

impl SecretStore for MemorySecretStore {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        check_account(account)?;
        Ok(self.items.lock().unwrap().get(account).cloned())
    }
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        check_account(account)?;
        let mut items = self.items.lock().unwrap();
        if secret.is_empty() {
            items.remove(account);
        } else {
            items.insert(account.to_owned(), secret.to_owned());
        }
        Ok(())
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        check_account(account)?;
        self.items.lock().unwrap().remove(account);
        Ok(())
    }
}

/// The store a real app instance uses on this platform.
pub fn platform_store() -> std::sync::Arc<dyn SecretStore> {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    {
        std::sync::Arc::new(OsKeychainStore)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        std::sync::Arc::new(MemorySecretStore::default())
    }
}

/// Whether [`platform_store`] persists secrets (reported as `supportsKeychain`).
pub const PLATFORM_HAS_KEYCHAIN: bool = cfg!(any(
    target_os = "macos",
    target_os = "windows",
    target_os = "linux"
));

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_store_roundtrip() {
        let store = MemorySecretStore::default();
        assert_eq!(store.get("provider:openai").unwrap(), None);
        store.set("provider:openai", "sk-test-一二三").unwrap();
        assert_eq!(
            store.get("provider:openai").unwrap().as_deref(),
            Some("sk-test-一二三")
        );
        store.set("provider:openai", "sk-new").unwrap();
        assert_eq!(
            store.get("provider:openai").unwrap().as_deref(),
            Some("sk-new")
        );
        assert_eq!(store.get("provider:other").unwrap(), None);
        store.delete("provider:openai").unwrap();
        assert_eq!(store.get("provider:openai").unwrap(), None);
        // Deleting twice and setting an empty secret are both clean no-ops.
        store.delete("provider:openai").unwrap();
        store.set("provider:x", "v").unwrap();
        store.set("provider:x", "").unwrap();
        assert_eq!(store.get("provider:x").unwrap(), None);
        assert!(store.get("  ").is_err());
    }

    #[test]
    fn store_is_object_safe() {
        let store: std::sync::Arc<dyn SecretStore> =
            std::sync::Arc::new(MemorySecretStore::default());
        store.set("a", "b").unwrap();
        assert_eq!(store.get("a").unwrap().as_deref(), Some("b"));
    }
}
