package com.abbashz.nexaid

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Protects the embedded engine's session-encryption key with the Android Keystore.
 *
 * The Keystore AES key is non-exportable. A random 32-byte session key is wrapped with it and the
 * wrapped value (IV + GCM ciphertext) is stored in the app's private files directory. At boot the
 * key is unwrapped and handed to the Node engine through BALE_SESSION_KEY, so Bale session files
 * are encrypted with a key an attacker cannot read off the filesystem alone.
 */
object SessionKeyProvider {
    private const val KEYSTORE = "AndroidKeyStore"
    private const val KEY_ALIAS = "nexaid-session-key"
    private const val WRAP_FILE = "session-key.wrap"
    private const val GCM_TAG_BITS = 128
    private const val IV_BYTES = 12

    @Synchronized
    fun getOrCreate(context: Context): String {
        val file = File(context.filesDir, WRAP_FILE)
        val key = keystoreKey()

        if (file.exists()) {
            try {
                val raw = Base64.decode(file.readText(), Base64.NO_WRAP)
                require(raw.size > IV_BYTES)
                val iv = raw.copyOfRange(0, IV_BYTES)
                val wrapped = raw.copyOfRange(IV_BYTES, raw.size)
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
                return Base64.encodeToString(cipher.doFinal(wrapped), Base64.NO_WRAP)
            } catch (_: Exception) {
                // The Keystore key was lost (backup restore, reinstall): start over.
                file.delete()
            }
        }

        val secret = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val wrapped = cipher.doFinal(secret)
        file.writeText(Base64.encodeToString(cipher.iv + wrapped, Base64.NO_WRAP))
        return Base64.encodeToString(secret, Base64.NO_WRAP)
    }

    private fun keystoreKey(): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return generator.generateKey()
    }
}
