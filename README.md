# Poly Haven API

The public API used by polyhaven.com itself, as well as any third party applications.

Provides endpoints for getting lists of assets, categories, and information about individual assets as well.

Currently live at https://api.polyhaven.com

Free to use for any purpose, personal or commercial, forever. The assets themselves are CC0 and never require attribution — but building on the live API specifically requires a small "Powered by Poly Haven" credit. See the Terms of Service below for details.

Every request needs a `User-Agent` header with the name of your app or project. A link and a few words about what it is for are optional, but they help us understand who uses the library:

```
curl -H "User-Agent: MyApp/1.0 (https://example.com/my-app; archviz scene builder)" https://api.polyhaven.com/assets
```

**[API Documentation](https://redocly.github.io/redoc/?url=https://api.polyhaven.com/api-docs/swagger.json&nocors)**

**[Example script](https://polyhaven.com/our-api#example-script)**

**[Terms of Service](https://github.com/Poly-Haven/Public-API/blob/master/ToS.md)**
