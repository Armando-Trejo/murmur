package com.personal.murmur

import org.junit.Assert.*
import org.junit.Test

class LoginRulesTest {
    private fun youtube(host: String?, scheme: String = "https") = LoginRules.allowed("youtube", scheme, host)
    @Test fun opensOnlyTheProvidersPages() {
        listOf("accounts.google.com", "accounts.google.com.mx", "accounts.google.es", "accounts.google.co.uk", "www.youtube.com", "music.youtube.com", "accounts.youtube.com").forEach { assertTrue(it, youtube(it)) }
        listOf("google.com.evil.io", "notgoogle.com", "evilyoutube.com", "accounts.google.company", "example.com", null).forEach { assertFalse("$it", youtube(it)) }
        assertFalse(youtube("music.youtube.com", "http"))
        assertTrue(LoginRules.allowed("spotify", "https", "accounts.spotify.com"))
        assertFalse(LoginRules.allowed("spotify", "https", "music.youtube.com"))
    }
    @Test fun recognisesASession() {
        assertTrue(LoginRules.signedIn("youtube", "YSC=1; SAPISID=abc"))
        assertTrue(LoginRules.signedIn("youtube", "__Secure-3PAPISID=abc"))
        assertFalse(LoginRules.signedIn("youtube", "YSC=1; VISITOR=SAPISID=x"))
        assertFalse(LoginRules.signedIn("youtube", "SAPISID="))
        assertFalse(LoginRules.signedIn("youtube", null))
        assertTrue(LoginRules.signedIn("spotify", "sp_dc=1"))
    }
}
