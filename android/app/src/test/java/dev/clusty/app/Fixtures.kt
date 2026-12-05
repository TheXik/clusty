package dev.clusty.app

import dev.clusty.app.protocol.WireJson
import kotlinx.serialization.json.JsonElement
import java.io.File

/** Reads the shared golden files in <repo>/protocol-fixtures (made by protocol-fixtures/generate.ts). */
object Fixtures {
    val dir: File by lazy {
        var d: File? = File("").absoluteFile
        while (d != null) {
            val f = File(d, "protocol-fixtures")
            if (f.isDirectory) return@lazy f
            d = d.parentFile
        }
        error("protocol-fixtures not found above ${File("").absolutePath}")
    }

    fun json(rel: String): JsonElement = WireJson.parseToJsonElement(File(dir, rel).readText())
}
