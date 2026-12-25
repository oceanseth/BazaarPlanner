# BazaarPlanner
A web application for planning and optimizing your Bazaar strategies.

Builds and Releases upon push to production to https://www.bazaarplanner.com
Or, runs locally at http://localhost:3000

## 🚀 Getting Started

### Prerequisites
- Node.js (v18 or higher recommended)
- npm or yarn

### Installation and Development

1. Clone the repository:
    git clone https://github.com/oceanseth/BazaarPlanner.git
    cd BazaarPlanner

2. Install dependencies:
    npm install

3. Run the development server:
    npm run dev
    
    This will start the local server at http://localhost:3000

4. Build for production: (runs automatically upon push to production)
    npm run build
    
    The built files will be in the build directory.

## 📁 Project Structure
- `js/` - Main javascript Classes. Lowercase filesnames are utility/initial setup scripts.
- `public/` - Static assets (images, etc.) these will be pushed to s3 
- `build/` - Production build output (generated)
- `lambdas/` - functions on aws (twitch login requires one), this directory functions as a separate serverless project and should have it's own readme

## 🃏 Items, skills and monsters
Each card is one JSON file in `data/items/`, `data/skills/` or `data/monsters/`. `items.js`, `skills.js` and `monsters.js` are generated from them, so don't edit those three.

After changing a file in `data/`: `npm run data:build`

After a game patch:
1. Start The Bazaar and wait for the main menu. That refreshes the game's card file, which has every card's triggers, targets and cooldowns.
2. Run `npm run data:update`. It downloads one file from [bazaardb.gg](https://bazaardb.gg) (at most once a day, please keep it that way), imports, and rebuilds. If Chrome shows a "verify you are human" check, solve it.
3. The importer compares every card with bazaardb.gg and lists any that differ. A list means step 1 hasn't picked up the patch yet.
4. Run `npm test`. It puts every card, tier and enchantment through real fights and reports any rule the engine doesn't know.

How cards work in a fight: each card's `rules` say "when *Trigger* happens, do *Action*" and "while *Prerequisites* hold, change *Attribute*". `js/rules/RuleEngine.js` runs them. No code is specific to one card, so a new card needs code only if it brings a new kind of trigger, action or condition. The older text parser in `js/Item.js` now only handles community items and cards whose text someone edited on the site.

## 🔧 Tech Stack
- Vite - Build tool and development server
- AWS (S3 + CloudFront) - Hosting and CDN
- Firebase - Database and Auth ( see firebase.json and database.rules.json / to deploy rules run `firebase deploy --only database` )

## 🤝 Contributing
Contributions are welcome! Feel free to submit issues and pull requests.

## 🎥 Development Streams
Development of this project is occasionally streamed on [Twitch](https://twitch.tv/bazaarplanner). Follow to catch future development sessions!

## 📝 License
This project is open source and available under the MIT License.

## ✨ Author
Created by Seth Caldwell
- Twitch: [SimplyStrong](https://twitch.tv/simplystrong)
- GitHub: [oceanseth](https://github.com/oceanseth)

## 🔮 Future Plans
- See the About section for more information.

## Email Documentation
Emails received by the support email address are saved in s3 bucket bazaarplanner.com/emails. We still need to write a lambda to forward these to our team email address.
To send an email from the console as our team staff, use the following command:
aws ses send-email --from "support@bazaarplanner.com" --destination "ToAddresses=someemail@somedomain.com" --message "{\"Subject\": {\"Data\": \"testing email from console\"},\"Body\":{\"Text\":{\"Data\":\"lets see if this works\"}}}"

Feel free to star ⭐ the repo if you find it useful!
