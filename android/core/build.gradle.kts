import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// Everything the app decides or computes, with no Android in it: encryption, the server's API,
// conversations and push contents. The app module only adds screens and Android's own services.
plugins {
    id("org.jetbrains.kotlin.jvm")
    `java-test-fixtures`
    id("info.solidsoft.pitest")
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions { jvmTarget.set(JvmTarget.JVM_17) }
}

dependencies {
    api("org.jetbrains.kotlinx:kotlinx-serialization-json:1.11.0")
    testImplementation(platform("org.junit:junit-bom:6.1.3"))
    testImplementation("org.junit.jupiter:junit-jupiter")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
    testImplementation("io.kotest:kotest-property:6.3.0")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.11.0")
}

// The JDK drops an Origin header unless told not to; Android sends it.
val allowOrigin = "-Dsun.net.http.allowRestrictedHeaders=true"

tasks.test {
    useJUnitPlatform()
    jvmArgs(allowOrigin)
    // They talk to a running server, so an earlier result says nothing about this one.
    outputs.upToDateWhen { false }
    outputs.cacheIf { false }
}

pitest {
    pitestVersion.set("1.31.1")
    junit5PluginVersion.set("1.2.3")
    targetClasses.set(listOf("com.adm.privatephone.core.*"))
    // The tests share one server and one database.
    threads.set(1)
    mutationThreshold.set(80)
    timestampedReports.set(false)
    jvmArgs.set(listOf(allowOrigin))
    // Kotlin's own null checks on parameters can't be reached from Kotlin callers.
    avoidCallsTo.set(listOf("kotlin.jvm.internal"))
}

tasks.pitest {
    // As for the tests: they talk to a running server.
    outputs.upToDateWhen { false }
    outputs.cacheIf { false }
}
