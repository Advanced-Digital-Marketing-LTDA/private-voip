import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

// release.properties stays on the computer that builds the app (see deploy/README.md): appOrigin, storeFile
// and keyAlias. The keystore's password comes from KEYSTORE_PASSWORD, never from a file.
val release = Properties().apply {
    val file = rootProject.file("release.properties")
    if (file.exists()) file.inputStream().use(::load)
}

// The server's address, built in: passkeys work only between this one site and this app.
val appOrigins = setOfNotNull(providers.gradleProperty("appOrigin").orNull, release.getProperty("appOrigin"))
if (appOrigins.size > 1) {
    throw GradleException("appOrigin is $appOrigins: the Gradle property (or ORG_GRADLE_PROJECT_appOrigin) and release.properties disagree")
}
val appOrigin: String = appOrigins.singleOrNull()
    ?: throw GradleException("Set appOrigin to the server's address: in android/release.properties, or -PappOrigin=https://...")

if (!Regex("""https://[a-z0-9.-]+(:\d+)?|http://localhost:\d+""").matches(appOrigin)) {
    throw GradleException("appOrigin must be https:// and a host name with no path, such as https://phone.example.com")
}

android {
    namespace = "com.adm.privatephone"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        // The server names this id in its asset links (server/src/auth.ts).
        applicationId = "com.adm.privatephone"
        // Android 14: the first whose own Credential Manager brings passkeys without Google Play services.
        minSdk = 34
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        buildConfigField("String", "APP_ORIGIN", "\"$appOrigin\"")
        // The app's half of the link between it and the site; the site's half is /.well-known/assetlinks.json.
        resValue("string", "asset_statements", """[{\"include\": \"$appOrigin/.well-known/assetlinks.json\"}]""")
    }

    signingConfigs {
        create("release") {
            release.getProperty("storeFile")?.let { storeFile = rootProject.file(it) }
            keyAlias = release.getProperty("keyAlias")
            storePassword = System.getenv("KEYSTORE_PASSWORD")
            keyPassword = System.getenv("KEYSTORE_PASSWORD")
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("release")
            isMinifyEnabled = false
        }
    }

    buildFeatures {
        buildConfig = true
        compose = true
        resValues = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        abortOnError = true
        warningsAsErrors = true
        // Newer versions of libraries and tools are updated on purpose, not when lint notices them.
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", "OldTargetApi")
    }
}

dependencies {
    implementation(project(":core"))
    implementation(platform("androidx.compose:compose-bom:2026.12.00"))
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.13.1")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.11.1")
    // Without credentials-play-services-auth: Android's own Credential Manager, no Google Play services.
    implementation("androidx.credentials:credentials:1.6.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    androidTestImplementation(testFixtures(project(":core")))
    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("androidx.test.uiautomator:uiautomator:2.4.1")
}
