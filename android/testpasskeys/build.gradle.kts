plugins {
    id("com.android.application")
}

android {
    namespace = "com.adm.testpasskeys"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        applicationId = "com.adm.testpasskeys"
        minSdk = 34
        targetSdk = 36
        versionCode = 1
        versionName = "1"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation(testFixtures(project(":core")))
    implementation("androidx.credentials:credentials:1.6.0")
}
