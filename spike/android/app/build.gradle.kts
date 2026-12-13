plugins {
    id("com.android.application")
}

android {
    namespace = "com.adm.privacyvoip.spike"
    compileSdk = 37

    defaultConfig {
        applicationId = "com.adm.privacyvoip.spike"
        minSdk = 29
        targetSdk = 36
        versionCode = 1
        versionName = "0.0.1-spike"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        abortOnError = true
        warningsAsErrors = false
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.core:core-telecom:1.1.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation("com.twilio:voice-android:6.11.1")
    implementation("org.unifiedpush.android:connector:3.3.6")
}
