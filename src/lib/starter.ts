/** Starter list v2 (story 12): groups with their icon and circle colour, categories with their icon (their circle takes the group's colour). Created with every new household. */
export const STARTER_GROUPS: { name: string; type: "expense" | "income"; icon: string; color: string; categories: [name: string, icon: string][] }[] = [
  { name: "Food & Drink", type: "expense", icon: "🍽️", color: "#FFD8A8", categories: [["Groceries", "🛒"], ["Eating Out", "🍜"], ["Coffee & Snacks", "☕"], ["Food Delivery", "🛵"]] },
  { name: "Home", type: "expense", icon: "🏠", color: "#A5D8FF", categories: [["Rent", "🔑"], ["Electricity", "⚡"], ["Water", "💧"], ["Gas", "🔥"], ["Internet", "🌐"], ["Home Maintenance", "🔧"], ["Domestic Help", "🧹"]] },
  { name: "Transport", type: "expense", icon: "🚗", color: "#FFC9C9", categories: [["Fuel", "⛽"], ["Parking & Toll", "🅿️"], ["Ride Hailing", "🚕"], ["Public Transport", "🚌"], ["Vehicle Service", "🛠️"], ["Vehicle Tax", "🪪"]] },
  { name: "Bills & Subscriptions", type: "expense", icon: "📱", color: "#BAC8FF", categories: [["Phone & Data", "📶"], ["Streaming", "📺"], ["Software", "💻"]] },
  { name: "Shopping", type: "expense", icon: "🛍️", color: "#FCC2D7", categories: [["Clothes", "👕"], ["Household Items", "🧺"], ["Electronics", "🔌"], ["Personal Care", "🧴"]] },
  { name: "Health", type: "expense", icon: "💊", color: "#96F2D7", categories: [["Doctor", "🩺"], ["Pharmacy", "💊"], ["Health Insurance", "🏥"], ["Fitness", "🏋️"]] },
  { name: "Family", type: "expense", icon: "👶", color: "#FFEC99", categories: [["Children", "🧸"], ["School Fees", "🎓"], ["Parents Support", "👵"], ["Pets", "🐾"]] },
  { name: "Fun", type: "expense", icon: "🎉", color: "#EEBEFA", categories: [["Entertainment", "🎬"], ["Hobbies", "🎨"], ["Travel", "✈️"]] },
  { name: "Giving", type: "expense", icon: "🤲", color: "#B2F2BB", categories: [["Zakat & Tithe", "🕌"], ["Donations", "❤️"], ["Gifts", "🎁"]] },
  { name: "Financial", type: "expense", icon: "🏦", color: "#D0BFFF", categories: [["Bank Fees", "💳"], ["Loan Interest", "💸"], ["Taxes", "🧾"], ["Life Insurance", "🛡️"]] },
  { name: "Other", type: "expense", icon: "📦", color: "#E9ECEF", categories: [["Other Expense", "🏷️"]] },
  { name: "Work", type: "income", icon: "💼", color: "#A5D8FF", categories: [["Salary", "💵"], ["Bonus", "🎊"], ["Freelance", "🧑‍💻"]] },
  { name: "Investment", type: "income", icon: "📈", color: "#B2F2BB", categories: [["Interest Income", "🪙"], ["Dividends", "📊"], ["Rental Income", "🏘️"]] },
  { name: "Other", type: "income", icon: "💰", color: "#FFEC99", categories: [["Gifts Received", "🎀"], ["Refunds", "↩️"], ["Cashback", "🤑"], ["Other Income", "➕"]] },
];
